import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  attachments,
  contacts,
  events,
  messages,
  projectContacts,
  projects,
  requests,
  type Database,
  storeInboundMessage,
  type TurnInput,
} from "@request-agent/core";
import {
  bruno,
  seedDatabase,
  useServerTestDatabase,
  useTestDatabase,
} from "@request-agent/core/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { streamedRequest, streamOf } from "../../test/streamed-request.ts";
import { failingWhen } from "../../test/failing-database.ts";
import { agentRates } from "../agent-quota.ts";
import type { HandledMessage } from "../agent/handle-message.ts";
import {
  conversationHeader,
  conversationLifetimeMs,
  createWidgetApp,
  identityHeader,
  maxBodyBytes,
  quotaRecountIntervalMs,
} from "./adapter.ts";
import {
  maxConcurrentUploads,
  maxSmallBytes,
  maxWaitingMessages,
  maxWaitingPerSender,
  messageRate,
  readRate,
} from "./admission.ts";
import { signIdentity } from "./identity.ts";
import { listenForWidget } from "./start.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();

const secret = "a-secret-shared-with-the-portal-application";
const portal = "https://portal.example.com";
const answer = "Votre demande est enregistrée sous la référence REQ-0001.";
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function widgetFor(
  handle?: (input: TurnInput) => Promise<HandledMessage>,
  attachmentsQuotaBytes = 1024 * 1024 * 1024,
  more: {
    db?: Database;
    now?: () => Date;
    trustProxy?: boolean;
    allowedOrigins?: string[];
    identitySecrets?: Map<string, string>;
  } = {},
) {
  const inputs: TurnInput[] = [];
  const folder = await mkdtemp(join(tmpdir(), "widget-"));
  const widget = await createWidgetApp({
    db: more.db ?? getAppDatabase(),
    now: more.now,
    trustProxy: more.trustProxy,
    unrecordedRetryDelayMs: 0,
    handle:
      handle ??
      ((input) => {
        inputs.push(input);
        return Promise.resolve({ reply: answer, filedBySystem: false });
      }),
    allowedOrigins: more.allowedOrigins ?? [portal],
    identitySecrets: more.identitySecrets ?? new Map([["PORTAL", secret]]),
    attachmentsDir: folder,
    attachmentsQuotaBytes,
    logger: { info: () => undefined, error: () => undefined },
    retryDelaysMs: [0, 0],
  });
  return { ...widget, inputs, folder };
}

function newMessage(fields: Record<string, string>, files: File[] = []) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, value);
  }
  for (const file of files) {
    form.append("files", file);
  }
  return { method: "POST", body: form, headers: { origin: portal } };
}

// The same request, about a conversation: its token is in a header.
const about = (token: string, init: { headers?: Record<string, string> } = {}) => ({
  ...init,
  headers: { ...init.headers, [conversationHeader]: token },
});
const readPath = "/widget/conversation";
const replyPath = "/widget/conversation/messages";

// Where a request comes from, as the Node.js server gives it to the app.
const fromAddress = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });

// What the portal application gives the widget for the person signed in.
function signed(email = bruno) {
  const identity = signIdentity(secret, email, "PORTAL", new Date());
  return {
    email: identity.email,
    project: identity.project,
    expires: String(identity.expires),
    signature: identity.signature,
  };
}

// More people of the client who work on the project of the portal.
async function addColleagues(emails: string[]): Promise<void> {
  const rows = await getDatabase().select({ id: projects.id, key: projects.key }).from(projects);
  const projectId = rows.find(({ key }) => key === "PORTAL")?.id ?? "";
  const added = await getDatabase()
    .insert(contacts)
    .values(emails.map((email) => ({ email })))
    .returning({ id: contacts.id });
  await getDatabase()
    .insert(projectContacts)
    .values(added.map(({ id }) => ({ contactId: id, projectId })));
}

// A message without files, with its size, as a browser sends it.
function announced(init: ReturnType<typeof newMessage>) {
  return { ...init, headers: { ...init.headers, "content-length": String(maxSmallBytes) } };
}

// The same message, with the place of the person signed in asked for first.
function placed(init: ReturnType<typeof newMessage>, identity: Record<string, string>) {
  const headers = { ...init.headers, [identityHeader]: String(new URLSearchParams(identity)) };
  return { ...init, headers };
}

async function conversationOf(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("conversation" in body)) {
    throw new Error("No conversation");
  }
  return String(body.conversation);
}

// Each request says it comes from another address, through the same proxy or the same person.
const readOften = async (trustProxy: boolean, forwardedFor: (index: number) => string) => {
  const widget = await widgetFor(undefined, undefined, { trustProxy });
  const read = async (forwarded: string) => {
    const init = about("unknown", { headers: { "x-forwarded-for": forwarded } });
    return (await widget.app.request(readPath, init, fromAddress("127.0.0.1"))).status;
  };
  for (let index = 0; index < readRate.max; index += 1) {
    // oxlint-disable-next-line no-await-in-loop
    await read(forwardedFor(index));
  }
  return read;
};

const capture = () => new File([png], "capture.png", { type: "image/png" });

describe("the widget channel", () => {
  it("serves the script that applications embed", async () => {
    const { app } = await widgetFor();

    const response = await app.request("/widget/widget.js");

    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(await response.text()).toContain("attachShadow");

    // A browser that has it already does not get it again until it changes.
    const again = await app.request("/widget/widget.js", {
      headers: { "If-None-Match": response.headers.get("etag") ?? "" },
    });
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(again.status).toBe(304);
  });

  it("stores a message of a signed-in person with its file, and hands it to the agent as verified", async () => {
    const widget = await widgetFor();

    const response = await widget.app.request(
      "/widget/messages",
      newMessage(
        { kind: "BUG", text: "Le bouton Valider ne répond plus.", ...signed(), project: "portal" },
        [new File([png], "capture.png", { type: "image/png" })],
      ),
    );
    await widget.idle();

    expect(response.status).toBe(202);
    expect(response.headers.get("access-control-allow-origin")).toBe(portal);
    expect(widget.inputs).toEqual([
      { messageId: expect.any(String), trust: "VERIFIED", channelAddress: "PORTAL" },
    ]);
    const [message] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(message).toMatchObject({
      channel: "WIDGET",
      sender: bruno,
      subject: "Signalement d'un bug",
      bodyText: "Le bouton Valider ne répond plus.",
    });
    const [file] = await getDatabase().select().from(attachments);
    expect(file).toMatchObject({
      filename: "capture.png",
      contentType: "image/png",
      sizeBytes: 11,
    });
    expect(await readdir(widget.folder)).toEqual([file?.storageRef]);
    expect(new Uint8Array(await readFile(join(widget.folder, file?.storageRef ?? "")))).toEqual(
      png,
    );
  });

  it("receives once a message sent again because its answer was lost", async () => {
    const widget = await widgetFor();
    // The browser draws a secret for each message, and keeps it when it sends the message again.
    const ids = { Panne: "a1".repeat(32), Encore: "b2".repeat(32) };
    const send = (path: string, text: keyof typeof ids, conversation = "") =>
      widget.app.request(
        path,
        about(
          conversation,
          newMessage({ kind: "BUG", id: ids[text], text, ...signed() }, [capture()]),
        ),
      );

    const token = await conversationOf(await send("/widget/messages", "Panne"));
    const again = await conversationOf(await send("/widget/messages", "Panne"));
    const reply = await send(replyPath, "Encore", token);
    const replyAgain = await send(replyPath, "Encore", token);
    await widget.idle();

    expect(again).toBe(token);
    expect([reply.status, replyAgain.status]).toEqual([202, 202]);
    expect(widget.inputs).toHaveLength(2);
    const stored = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    const received = stored.filter((message) => message.direction === "INBOUND");
    expect(received.map((message) => message.bodyText)).toEqual(["Panne", "Encore"]);
    expect(await readdir(widget.folder)).toHaveLength(2);
    // The database never holds what opens the conversation.
    expect(JSON.stringify(stored)).not.toContain(ids.Panne);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it("receives once a message sent twice at the same time, and refuses an invented identifier", async () => {
    const widget = await widgetFor();
    const send = (id: string) =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", id, text: "Panne", ...signed() }),
      );

    const [first, second] = await Promise.all([send("c3".repeat(32)), send("c3".repeat(32))]);
    await widget.idle();

    expect([first?.status, second?.status]).toEqual([202, 202]);
    expect(widget.inputs).toHaveLength(1);
    expect((await send("not-a-secret")).status).toBe(400);
  });

  it("shows the conversation with the answer of the agent to the browser that holds it", async () => {
    const widget = await widgetFor();
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: "Où en est ma demande ?", ...signed() }),
      ),
    );
    await widget.idle();

    const thread: unknown = await (await widget.app.request(readPath, about(token))).json();

    expect(thread).toEqual({
      messages: [
        {
          fromAgent: false,
          text: "Où en est ma demande ?",
          sentAt: expect.any(String),
          attachments: [],
        },
        { fromAgent: true, text: answer, sentAt: expect.any(String), attachments: [] },
      ],
      requests: [],
      waiting: false,
    });
    expect((await widget.app.request(readPath, about("unknown"))).status).toBe(404);
  });

  it("counts a line break as one character, as the widget does", async () => {
    const widget = await widgetFor();
    // Forms send each of these line breaks as two characters.
    const longest = "a\n".repeat(2499) + "aa";
    const send = (text: string) =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: text.replaceAll("\n", "\r\n"), email: bruno }),
      );

    const accepted = await send(longest);
    const refused = await send(`${longest}a`);
    await widget.idle();

    expect(accepted.status).toBe(202);
    expect(refused.status).toBe(400);
    const [message] = await getDatabase()
      .select({ text: messages.bodyText })
      .from(messages)
      .orderBy(messages.receivedAt);
    expect(message?.text).toBe(longest);
  });

  it("gives the status of a request created by the conversation as a label and a code", async () => {
    // The agent files the message as a request in progress, as it would through its tools.
    const widget = await widgetFor(async (input) => {
      const [request] = await getDatabase()
        .insert(requests)
        .values({
          type: "BUG",
          status: "IN_PROGRESS",
          title: "Bouton Valider inactif",
          sourceChannel: "WIDGET",
        })
        .returning({ id: requests.id });
      await getDatabase()
        .insert(events)
        .values({
          requestId: request?.id ?? "",
          type: "CREATED",
          actorType: "AGENT",
          messageId: input.messageId,
        });
      return { reply: answer, filedBySystem: false };
    });
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Le bouton Valider ne répond plus.", ...signed() }),
      ),
    );
    await widget.idle();

    const thread: unknown = await (await widget.app.request(readPath, about(token))).json();

    expect(thread).toMatchObject({
      requests: [
        {
          reference: expect.stringMatching(/^REQ-\d{4}$/),
          title: "Bouton Valider inactif",
          status: "en cours de traitement",
          statusCode: "IN_PROGRESS",
        },
      ],
    });
  });

  it("treats a person as unverified without a valid signature of the application", async () => {
    const widget = await widgetFor();

    for (const identity of [
      { email: bruno },
      { ...signed(), email: "alice.martin@acme.example" },
      { ...signed(), signature: "0".repeat(64) },
      // Signed by the portal, but Alice does not work on the portal.
      signed("alice.martin@acme.example"),
      // A signature for the portal sent to another project.
      { ...signed(), project: "SHOP" },
    ]) {
      // One after the other, so the agent receives them in this order.
      // oxlint-disable-next-line no-await-in-loop
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: "Bonjour", ...identity }),
      );
    }
    await widget.idle();

    expect(widget.inputs.map((input) => input.trust)).toEqual([
      "UNVERIFIED",
      "UNVERIFIED",
      "UNVERIFIED",
      "UNVERIFIED",
      "UNVERIFIED",
    ]);
  });

  it("recognizes a signed person the team did not add, within the limits of the strangers", async () => {
    const widget = await widgetFor();
    const { max } = agentRates.stranger;
    for (let index = 0; index <= max; index += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: "Bonjour", ...signed("paul@globex.example") }),
        // Each message from another network address, which has a limit of its own.
        fromAddress(`203.0.113.${index}`),
      );
      // oxlint-disable-next-line no-await-in-loop
      await widget.idle();
    }

    expect(widget.inputs.map((input) => input.trust)).toEqual(
      Array.from({ length: max }, () => "VERIFIED"),
    );
  });

  it("keeps the person and the trust of the conversation for a reply", async () => {
    const widget = await widgetFor();
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      ),
    );
    await widget.idle();

    const response = await widget.app.request(
      replyPath,
      about(
        token,
        newMessage({ text: "Toujours en panne", ...signed(), email: "someone@else.example" }),
      ),
    );
    await widget.idle();

    expect(response.status).toBe(202);
    expect(widget.inputs.at(-1)).toMatchObject({ trust: "VERIFIED", channelAddress: "PORTAL" });
    const replies = await getDatabase().select({ sender: messages.sender }).from(messages);
    expect(replies.filter((row) => row.sender === bruno)).toHaveLength(2);
  });

  it("closes a conversation to its token once it has had no message for too long", async () => {
    let time = new Date();
    const widget = await createWidgetApp({
      db: getAppDatabase(),
      handle: () => Promise.resolve({ reply: answer, filedBySystem: false }),
      allowedOrigins: [portal],
      identitySecrets: new Map([["PORTAL", secret]]),
      attachmentsDir: await mkdtemp(join(tmpdir(), "widget-")),
      attachmentsQuotaBytes: 1024,
      logger: { info: () => undefined, error: () => undefined },
      now: () => time,
    });
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      ),
    );
    await widget.idle();

    time = new Date(time.getTime() + conversationLifetimeMs - 60_000);
    const open = await widget.app.request(readPath, about(token));
    expect(open.status).toBe(200);
    // Neither the browser of a shared computer nor a proxy keeps a private conversation.
    expect(open.headers.get("cache-control")).toBe("no-store");
    time = new Date(time.getTime() + 60_000);

    expect((await widget.app.request(readPath, about(token))).status).toBe(404);
    const reply = await widget.app.request(
      replyPath,
      about(token, newMessage({ text: "Toujours en panne", ...signed() })),
    );
    expect(reply.status).toBe(404);
  });

  it("still answers a page open since before the update, whose script puts the token in the address", async () => {
    const widget = await widgetFor();
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      ),
    );
    await widget.idle();
    const earlier = `/widget/conversations/${token}`;

    const reply = await widget.app.request(
      `${earlier}/messages`,
      newMessage({ text: "Encore en panne", ...signed() }),
    );
    await widget.idle();
    const read = await widget.app.request(earlier);

    expect(reply.status).toBe(202);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(await read.json())).toContain("Encore en panne");
    expect((await widget.app.request("/widget/conversations/unknown")).status).toBe(404);
  });

  it("treats a reply without the signature of the person as unverified", async () => {
    const widget = await widgetFor();
    const token = await conversationOf(
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      ),
    );
    await widget.idle();

    // Someone else on the same computer, who found the conversation in the browser.
    await widget.app.request(replyPath, about(token, newMessage({ text: "Annulez tout" })));
    await widget.idle();

    expect(widget.inputs.map((input) => input.trust)).toEqual(["VERIFIED", "UNVERIFIED"]);
  });

  it("refuses an incomplete message or a file of another type, and stores nothing", async () => {
    const widget = await widgetFor();

    const empty = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: " ", ...signed() }),
    );
    const zip = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Voici l'archive", ...signed() }, [
        // The start of a real ZIP header, with its null bytes.
        new File([new Uint8Array([0x50, 0x4b, 3, 4, 0x14, 0, 0, 0])], "logs.zip"),
      ]),
    );
    const unknown = await widget.app.request(
      replyPath,
      about("A".repeat(43), newMessage({ text: "Bonjour" })),
    );

    expect([empty.status, zip.status, unknown.status]).toEqual([400, 400, 404]);
    expect(await getDatabase().select().from(messages)).toHaveLength(0);
  });

  it("lets in a site, and trusts a key, added while it runs", async () => {
    const allowedOrigins: string[] = [];
    const identitySecrets = new Map<string, string>();
    const widget = await widgetFor(undefined, undefined, { allowedOrigins, identitySecrets });
    const send = () =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Bonjour", ...signed(), project: "portal" }),
      );

    expect((await send()).headers.get("access-control-allow-origin")).toBeNull();
    allowedOrigins.push(portal);
    identitySecrets.set("PORTAL", secret);
    expect((await send()).headers.get("access-control-allow-origin")).toBe(portal);

    await widget.idle();
    expect(widget.inputs.map(({ trust }) => trust)).toEqual(["UNVERIFIED", "VERIFIED"]);
  });

  it("answers preflight requests of the allowed applications only", async () => {
    const { app } = await widgetFor();
    const preflight = (origin: string) =>
      app.request("/widget/messages", {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers": identityHeader,
        },
      });

    const allowed = await preflight(portal);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(portal);
    expect(allowed.headers.get("access-control-allow-headers")).toBe(identityHeader);
    expect(
      (await preflight("https://evil.example")).headers.get("access-control-allow-origin"),
    ).toBe(null);
  });

  it("lets exactly the allowed number of messages wait, even when they arrive together", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));

    const responses = await Promise.all(
      Array.from({ length: maxWaitingMessages + 10 }, async (_, index) =>
        widget.app.request(
          "/widget/messages",
          announced(newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() })),
          fromAddress(`198.51.100.${index}`),
        ),
      ),
    );

    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 202)).toHaveLength(maxWaitingMessages);
    expect(statuses.filter((status) => status === 503)).toHaveLength(10);
    expect(await getDatabase().select().from(messages)).toHaveLength(maxWaitingMessages);
  });

  it("never makes a person the applications know wait for strangers", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));
    const send = (address: string, identity?: Record<string, string>) => {
      const message = announced(newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() }));
      return widget.app.request(
        "/widget/messages",
        identity === undefined ? message : placed(message, identity),
        fromAddress(address),
      );
    };
    await Promise.all(
      Array.from({ length: maxWaitingMessages }, async (_, index) => send(`198.51.100.${index}`)),
    );

    expect((await send("203.0.113.7")).status).toBe(503);
    expect((await send("203.0.113.7", signed())).status).toBe(202);
    // Only a right signature gives this place.
    expect((await send("203.0.113.7", { ...signed(), signature: "00" })).status).toBe(503);
    expect((await send("203.0.113.7", { ...signed(), email: "eve@evil.example" })).status).toBe(
      503,
    );
  });

  it("never makes a client of the team wait for the other accounts of the site", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));
    const send = (email: string) =>
      widget.app.request(
        "/widget/messages",
        placed(
          announced(newMessage({ kind: "QUESTION", text: "Bonjour", ...signed(email) })),
          signed(email),
        ),
        fromAddress("203.0.113.7"),
      );
    await Promise.all(
      Array.from({ length: maxWaitingMessages }, async (_, index) => send(`${index}@open.example`)),
    );

    expect((await send("one.more@open.example")).status).toBe(503);
    expect((await send(bruno)).status).toBe(202);
  });

  it("lets the colleagues of one company write together from one network address", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));
    const colleagues = [bruno, "a@acme.example", "b@acme.example", "c@acme.example"];
    await addColleagues(colleagues.slice(1));

    const responses = await Promise.all(
      colleagues.map(async (email) =>
        widget.app.request(
          "/widget/messages",
          placed(
            announced(newMessage({ kind: "QUESTION", text: "Bonjour", ...signed(email) })),
            signed(email),
          ),
          fromAddress("203.0.113.7"),
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([202, 202, 202, 202]);
  });

  it("receives the file of a person signed in while strangers send slowly", async () => {
    const widget = await widgetFor();
    const slow = Array.from({ length: maxConcurrentUploads }, async (_, index) =>
      widget.app.request(
        streamedRequest(new ReadableStream()),
        undefined,
        fromAddress(`198.51.100.${index}`),
      ),
    );
    void Promise.all(slow);
    const file = new File([png], "capture.png", { type: "image/png" });
    const message = newMessage({ kind: "BUG", text: "Panne", ...signed() }, [file]);

    const response = await widget.app.request(
      "/widget/messages",
      placed(message, signed()),
      fromAddress("203.0.113.7"),
    );

    expect(response.status).toBe(202);
  });

  it("answers a message cut on its way", async () => {
    const widget = await widgetFor();
    const broken = new ReadableStream<Uint8Array>({
      pull: () => Promise.reject(new Error("The connection is closed")),
    });

    expect((await widget.app.request(streamedRequest(broken))).status).toBe(408);
  });

  it("limits how often one network address reads", async () => {
    const widget = await widgetFor();
    const read = async (address: string) =>
      (await widget.app.request(readPath, about("unknown"), fromAddress(address))).status;
    for (let index = 0; index < readRate.max; index += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await read("203.0.113.7");
    }

    expect(await read("203.0.113.7")).toBe(429);
    expect(await read("198.51.100.4")).toBe(404);
  });

  it("counts the address that a trusted proxy adds last, and believes no address without a proxy", async () => {
    const viaProxy = await readOften(true, (index) => `10.0.0.${index}, 203.0.113.7`);
    expect(await viaProxy("10.0.1.1, 203.0.113.7")).toBe(429);
    expect(await viaProxy("203.0.113.7, 198.51.100.4")).toBe(404);

    const direct = await readOften(false, (index) => `10.0.0.${index}`);
    expect(await direct("198.51.100.4")).toBe(429);
  });

  it("does not verify a message by the place of its sender alone", async () => {
    const widget = await widgetFor();
    const message = newMessage({ kind: "BUG", text: "Panne", email: "eve@evil.example" });

    await widget.app.request("/widget/messages", placed(message, signed()));
    await widget.idle();

    expect(widget.inputs).toMatchObject([{ trust: "UNVERIFIED" }]);
  });

  it("refuses at once a message that is too large, by the size it announces", async () => {
    const widget = await widgetFor();
    const server = await listenForWidget(widget.app.fetch, "127.0.0.1", 0);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const { port } = server.address() as AddressInfo;
    const socket = connect(port, "127.0.0.1");
    try {
      // Nothing of the body is sent.
      socket.write(
        `POST /widget/messages HTTP/1.1\r\nHost: kira\r\nContent-Length: ${maxBodyBytes + 1}\r\n\r\n`,
      );
      const [received] = await once(socket, "data");

      expect(String(received)).toMatch(/^HTTP\/1\.1 413 /);
      expect(String(received)).toContain("3 fichiers de 5 Mo au plus");
    } finally {
      socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses a message too large that does not announce its size, and one that is not a form", async () => {
    const widget = await widgetFor();
    const post = async (chunks: Uint8Array[], contentType: string) =>
      (await widget.app.request(streamedRequest(streamOf(chunks), contentType))).status;
    const large = Array.from({ length: 17 }, () => new Uint8Array(1024 * 1024));
    const text = [new TextEncoder().encode("Bonjour")];

    expect(await post(large, "multipart/form-data; boundary=x")).toBe(413);
    expect(await post(text, "multipart/form-data; boundary=x")).toBe(400);
    expect(await post(text, "text/plain")).toBe(400);
  });

  it("takes messages without files while slow clients keep every place for files", async () => {
    const widget = await widgetFor();
    const server = await listenForWidget(widget.app.fetch, "127.0.0.1", 0);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const { port } = server.address() as AddressInfo;
    const slow = Array.from({ length: maxConcurrentUploads }, (_, index) => {
      const socket = connect({ port, host: "127.0.0.1", localAddress: `127.0.0.${index + 2}` });
      socket.write(
        `POST /widget/messages HTTP/1.1\r\nHost: kira\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: ${maxSmallBytes + 1}\r\n\r\n--x`,
      );
      return socket;
    });
    try {
      await Promise.all(slow.map((socket) => once(socket, "connect")));
      const response = await fetch(
        `http://127.0.0.1:${port}/widget/messages`,
        newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() }),
      );

      expect(response.status).toBe(202);
    } finally {
      for (const socket of slow) {
        socket.destroy();
      }
      await widget.idle();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps one address from filling the queue of the agent", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));
    const send = (address: string) =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() }),
        fromAddress(address),
      );
    for (let sent = 0; sent < maxWaitingPerSender; sent += 1) {
      // oxlint-disable-next-line no-await-in-loop
      expect((await send("203.0.113.7")).status).toBe(202);
    }

    const again = await send("203.0.113.7");
    expect(again.status).toBe(429);
    expect(await again.json()).toEqual({
      error: "Vos messages précédents sont en cours de traitement. Merci d'attendre leur réponse.",
    });
    expect((await send("198.51.100.4")).status).toBe(202);
  });

  it("limits the messages of one address over time, and says when to come back", async () => {
    const widget = await widgetFor();
    for (let sent = 0; sent < messageRate.max; sent += 1) {
      // Each one is handled before the next, so the queue never fills.
      // oxlint-disable-next-line no-await-in-loop
      await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() }),
        fromAddress("203.0.113.7"),
      );
      // oxlint-disable-next-line no-await-in-loop
      await widget.idle();
    }

    const refused = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "QUESTION", text: "Bonjour", ...signed() }),
      fromAddress("203.0.113.7"),
    );

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await getDatabase().select().from(messages)).toHaveLength(messageRate.max * 2);
  });

  it("refuses files beyond the quota of the folder, and still takes messages without files", async () => {
    const widget = await widgetFor(undefined, png.length * 2);
    const withFile = () =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Capture", ...signed() }, [new File([png], "a.png")]),
        fromAddress("203.0.113.7"),
      );

    expect((await withFile()).status).toBe(202);
    await widget.idle();
    expect((await withFile()).status).toBe(202);
    await widget.idle();
    const full = await withFile();
    const withoutFile = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Sans capture", ...signed() }),
      fromAddress("203.0.113.7"),
    );

    // The message without file is handled before the next test empties the database.
    await widget.idle();

    expect(full.status).toBe(503);
    expect(withoutFile.status).toBe(202);
    expect(await readdir(widget.folder)).toHaveLength(2);
  });

  it("counts the files already in the folder at start", async () => {
    const first = await widgetFor(undefined, png.length);
    await first.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Capture", ...signed() }, [new File([png], "a.png")]),
    );
    await first.idle();

    const restarted = await createWidgetApp({
      db: getAppDatabase(),
      handle: () => Promise.resolve({ reply: answer, filedBySystem: false }),
      allowedOrigins: [portal],
      identitySecrets: new Map(),
      attachmentsDir: first.folder,
      attachmentsQuotaBytes: png.length,
      logger: { info: () => undefined, error: () => undefined },
    });
    const refused = await restarted.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Capture", email: bruno }, [new File([png], "b.png")]),
    );

    expect(refused.status).toBe(503);
  });

  it("gives the place back when a message is refused, so the sender can correct it", async () => {
    const widget = await widgetFor(() => new Promise(() => undefined));
    for (let sent = 0; sent < maxWaitingPerSender + 2; sent += 1) {
      // oxlint-disable-next-line no-await-in-loop
      const refused = await widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: " ", ...signed() }),
        fromAddress("203.0.113.7"),
      );
      expect(refused.status).toBe(400);
    }

    const accepted = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      fromAddress("203.0.113.7"),
    );
    expect(accepted.status).toBe(202);
  });

  it("counts the messages left by a restart among those that wait, and never twice", async () => {
    const stored = Array.from({ length: maxWaitingMessages }, (_, index) =>
      storeInboundMessage(getAppDatabase(), {
        channel: "WIDGET",
        conversationExternalId: `conversation-${index}`,
        externalId: `message-${index}`,
        sender: bruno,
        bodyText: "Bonjour",
        raw: { verified: true, project: "PORTAL" },
        sentAt: new Date(),
      }),
    );
    await Promise.all(stored);
    const work = Promise.withResolvers<HandledMessage>();
    const widget = await widgetFor(() => work.promise);
    const send = () =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Panne", email: "eve@evil.example" }),
        fromAddress("203.0.113.7"),
      );

    // A person the applications know has other places.
    await expect.poll(async () => (await send()).status).toBe(503);
    work.resolve({ reply: answer, filedBySystem: false });
    await widget.idle();

    expect((await send()).status).toBe(202);
    await widget.idle();
  });

  it("handles at start the messages left unhandled by a restart", async () => {
    await storeInboundMessage(getAppDatabase(), {
      channel: "WIDGET",
      conversationExternalId: "a-conversation",
      externalId: "a-message",
      sender: bruno,
      bodyText: "Bonjour",
      raw: { verified: true, project: "PORTAL" },
      sentAt: new Date(),
    });

    const widget = await widgetFor();
    await widget.idle();

    expect(widget.inputs).toEqual([
      { messageId: expect.any(String), trust: "VERIFIED", channelAddress: "PORTAL" },
    ]);
    const stored = await getDatabase()
      .select({ direction: messages.direction })
      .from(messages)
      .orderBy(messages.receivedAt);
    expect(stored.map((row) => row.direction)).toEqual(["INBOUND", "OUTBOUND"]);
  });

  it("gives back the room of files deleted meanwhile, once the folder is measured again", async () => {
    let time = new Date("2026-11-20T10:00:00Z").getTime();
    const widget = await widgetFor(undefined, png.length, { now: () => new Date(time) });
    const withFile = () =>
      widget.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text: "Capture", ...signed() }, [new File([png], "a.png")]),
        fromAddress("203.0.113.7"),
      );

    expect((await withFile()).status).toBe(202);
    await widget.idle();
    expect((await withFile()).status).toBe(503);
    for (const name of await readdir(widget.folder)) {
      // oxlint-disable-next-line no-await-in-loop
      await rm(join(widget.folder, name));
    }
    const tooSoon = await withFile();
    time += quotaRecountIntervalMs;
    const measuredAgain = await withFile();
    await widget.idle();

    expect(tooSoon.status).toBe(503);
    expect(measuredAgain.status).toBe(202);
    expect(await readdir(widget.folder)).toHaveLength(1);
  });

  it("removes the files of a message the database could not store, so they take no room", async () => {
    const widget = await widgetFor(undefined, png.length, {
      db: failingWhen(getAppDatabase(), "transaction", () => true),
    });

    const failed = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Capture", ...signed() }, [new File([png], "a.png")]),
      fromAddress("203.0.113.7"),
    );

    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({
      error: "Votre message n'a pas pu être reçu. Merci de réessayer plus tard.",
    });
    expect(await readdir(widget.folder)).toEqual([]);
  });

  it("tries a message again later when not even its outcome could be recorded", async () => {
    let isDown = false;
    let refusals = 0;
    let calls = 0;
    const widget = await widgetFor(
      () => {
        calls += 1;
        // The database goes away while the model works, and comes back after it refused twice.
        isDown = calls === 1;
        return Promise.resolve({ reply: answer, filedBySystem: false });
      },
      undefined,
      {
        db: failingWhen(getAppDatabase(), "update", () => {
          const refuses = isDown && refusals < 2;
          refusals += refuses ? 1 : 0;
          return refuses;
        }),
      },
    );

    const sent = await widget.app.request(
      "/widget/messages",
      newMessage({ kind: "BUG", text: "Panne", ...signed() }),
      fromAddress("203.0.113.7"),
    );
    await widget.idle();
    const conversation = await widget.app.request(
      readPath,
      about(await conversationOf(sent), { headers: { origin: portal } }),
      fromAddress("203.0.113.7"),
    );

    expect(refusals).toBe(2);
    // The answer was ready: only its record is tried again.
    expect(calls).toBe(1);
    expect(await conversation.json()).toMatchObject({
      messages: [{ fromAgent: false }, { fromAgent: true, text: answer }],
      waiting: false,
    });
  });

  it("resumes the messages waiting at a restart even when the database is down at their turn", async () => {
    const stopped = await widgetFor(() => new Promise(() => {}));
    // One after the other, as a person sends them.
    for (const text of ["Un", "Deux", "Trois"]) {
      // oxlint-disable-next-line no-await-in-loop
      await stopped.app.request(
        "/widget/messages",
        newMessage({ kind: "BUG", text, ...signed() }),
        fromAddress("203.0.113.7"),
      );
    }
    let failures = 0;
    let started = false;
    const handled: string[] = [];
    const restarted = await widgetFor(
      (input) => {
        started = true;
        handled.push(input.messageId);
        return Promise.resolve({ reply: answer, filedBySystem: false });
      },
      undefined,
      {
        // The database goes away after the first message, for the two next ones.
        db: failingWhen(getAppDatabase(), "select", () => {
          const down = started && failures < 2;
          failures += down ? 1 : 0;
          return down;
        }),
      },
    );
    await restarted.idle();

    expect(failures).toBe(2);
    expect(new Set(handled).size).toBe(3);
  });

  it("counts each address apart once it listens, so one sender cannot block the others", async () => {
    const widget = await widgetFor();
    const server = await listenForWidget(widget.app.fetch, "::", 0);
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("The widget does not listen on a port");
    }
    const { port } = address;
    const send = (host: string) =>
      fetch(
        `http://${host}:${port}/widget/messages`,
        newMessage({ kind: "BUG", text: "Panne", email: bruno }),
      );
    try {
      for (let sent = 0; sent < messageRate.max; sent += 1) {
        // oxlint-disable-next-line no-await-in-loop
        expect((await send("127.0.0.1")).status).toBe(202);
        // oxlint-disable-next-line no-await-in-loop
        await widget.idle();
      }
      const sameSender = await send("127.0.0.1");
      const otherSender = await send("[::1]");
      await widget.idle();

      expect(sameSender.status).toBe(429);
      expect(otherSender.status).toBe(202);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
