import { describe, expect, it } from "vitest";

import { type FakeFetch, openWidget } from "../../test/fake-page.ts";
import { conversationHeader, identityHeader } from "./adapter.ts";
import { maxFileBytes } from "./files.ts";

const lost = "Réponse indisponible pour le moment.";
const saved = [{ token: "token-of-paul", title: "Ma facture" }];

function thread(texts: string[], waiting: boolean) {
  const sentAt = "2026-12-27T09:00:00.000Z";
  return {
    messages: texts.map((text, index) => ({
      fromAgent: index % 2 === 1,
      text,
      sentAt,
      attachments: [],
    })),
    requests: [],
    waiting,
  };
}

// A server that answers what the test sets, and counts how many times it is read.
function serverWith(first: FakeFetch) {
  const server = {
    answer: first,
    reads: 0,
    fetch: (...asked: Parameters<FakeFetch>) => {
      server.reads += 1;
      return server.answer(...asked);
    },
  };
  return server;
}
const gives =
  (body: unknown, status = 200) =>
  () =>
    Promise.resolve(Response.json(body, { status }));
// A connection that stays open and says nothing: only the widget can end it.
const isSilent: FakeFetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      reject(new Error("The widget stopped waiting"));
    });
  });
const isCut = () => Promise.reject(new TypeError("Failed to fetch"));

async function openConversation(server: ReturnType<typeof serverWith>) {
  const page = openWidget(saved, server.fetch);
  await page.click("Mes demandes");
  await page.click("Ma facture");
  return page;
}

describe("a conversation in the widget", () => {
  it("stays on the screen while the network is cut, then shows the answer", async () => {
    const server = serverWith(gives(thread(["Ma facture est fausse"], true)));
    const page = await openConversation(server);

    server.answer = isCut;
    await page.wait(5000);
    expect(page.read()).toContain("Ma facture est fausse");
    expect(page.read()).toContain(lost);

    server.answer = gives(thread(["Ma facture est fausse", "Votre demande REQ-0001."], false));
    await page.wait(5000);
    expect(page.read()).toContain("Votre demande REQ-0001.");
    expect(page.read()).toContain("Répondre");
    expect(page.read()).not.toContain(lost);
  });

  it("opens by itself when the network was cut at the first reading", async () => {
    const server = serverWith(isCut);
    const page = await openConversation(server);
    expect(page.read()).toContain(lost);

    server.answer = gives(thread(["Ma facture est fausse"], true));
    await page.wait(5000);

    expect(page.read()).toContain("Ma facture est fausse");
    expect(page.read()).not.toContain(lost);
  });

  it("waits longer after each failure, for a server that is down", async () => {
    const server = serverWith(gives({}, 503));
    const page = await openConversation(server);

    for (let second = 0; second < 300; second += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await page.wait(1000);
    }

    // At once, then after 5, 10, 20, 40 and 60 seconds, then every 60 seconds.
    expect(server.reads).toBe(8);
  });

  it("does not come back once the person went to another page", async () => {
    const late = Promise.withResolvers<Response>();
    const server = serverWith(gives(thread(["Ma facture est fausse"], true)));
    const page = await openConversation(server);
    server.answer = () => late.promise;
    await page.wait(5000);

    await page.click("Nouvelle demande");
    late.resolve(Response.json(thread(["Ma facture est fausse", "Réponse"], false)));
    await page.wait(5000);

    expect(page.read()).toContain("Votre adresse e-mail");
    expect(page.read()).not.toContain("Ma facture est fausse");
    expect(server.reads).toBe(2);
  });

  it("keeps the place of someone who reads above, and follows someone at the bottom", async () => {
    const server = serverWith(gives(thread(["Premier message"], true)));
    const page = await openConversation(server);
    Object.assign(page.body, { scrollHeight: 1000, clientHeight: 400 });

    page.body.scrollTop = 100;
    await page.wait(5000);
    expect(page.body.scrollTop).toBe(100);
    server.answer = gives(thread(["Premier message", "Une réponse"], true));
    await page.wait(5000);
    expect(page.body.scrollTop).toBe(100);

    page.body.scrollTop = 600;
    server.answer = gives(thread(["Premier message", "Une réponse", "Merci"], true));
    await page.wait(5000);
    expect(page.body.scrollTop).toBe(1000);
  });

  it("tells that a conversation no longer exists, and stops reading it", async () => {
    const server = serverWith(gives({}, 404));
    const page = await openConversation(server);

    await page.wait(60_000);

    expect(page.read()).toContain("Cette conversation est introuvable.");
    expect(server.reads).toBe(1);
  });

  it("reads again when a connection stays silent, then at the usual pace", async () => {
    const server = serverWith(gives(thread(["Ma facture est fausse"], true)));
    const page = await openConversation(server);
    server.answer = isSilent;
    await page.wait(5000);
    await page.wait(15_000);
    expect(page.read()).toContain(lost);

    server.answer = gives(thread(["Ma facture est fausse"], true));
    await page.wait(5000);
    server.answer = isCut;
    await page.wait(5000);
    const reads = server.reads;
    await page.wait(5000);

    expect(server.reads).toBe(reads + 1);
  });
});

const withStatus = (statusCode: string) =>
  gives({
    ...thread(["Ma facture est fausse", "Votre demande REQ-0001."], false),
    requests: [{ reference: "REQ-0001", title: "Facture", status: "", statusCode }],
  });

async function openAnswered() {
  const server = serverWith(withStatus("NEW"));
  const page = await openConversation(server);
  await page.toggle();
  expect(page.read()).toContain("Enregistrée");
  return { server, page };
}

describe("the status of a request in the widget", () => {
  it("follows the team, without losing the reply being written", async () => {
    const { server, page } = await openAnswered();
    const field = page.field();
    Object.assign(field ?? {}, { value: "Voici la suite" });

    server.answer = withStatus("IN_PROGRESS");
    await page.wait(60_000);

    expect(page.read()).toContain("En cours");
    expect(page.field()).toBe(field);
    expect(page.field()?.value).toBe("Voici la suite");
  });

  it("keeps the reply and says nothing when a reading fails, then goes on", async () => {
    const { server, page } = await openAnswered();
    const field = page.field();

    server.answer = isCut;
    await page.wait(60_000);
    expect(page.read()).not.toContain(lost);
    expect(page.field()).toBe(field);

    server.answer = withStatus("RESOLVED");
    await page.wait(60_000);
    expect(page.read()).toContain("Résolue");
    expect(page.field()).toBe(field);
  });

  it("goes on at the pace of an answer when another tab replied and a reading fails", async () => {
    const { server, page } = await openAnswered();
    const field = page.field();
    server.answer = gives(thread(["Ma facture est fausse", "Laquelle ?", "Celle de mai"], true));
    await page.wait(60_000);
    expect(page.read()).toContain("L'agent prépare sa réponse…");

    server.answer = isCut;
    await page.wait(5000);
    server.answer = withStatus("NEW");
    await page.wait(5000);

    expect(page.read()).toContain("Votre demande REQ-0001.");
    expect(page.read()).not.toContain(lost);
    expect(page.field()).toBe(field);
  });

  it("keeps the reply being written when the conversation no longer exists", async () => {
    const { server, page } = await openAnswered();
    Object.assign(page.field() ?? {}, { value: "Voici la suite" });

    server.answer = gives({}, 404);
    await page.wait(60_000);
    const { reads } = server;
    await page.setVisible(true);
    await page.wait(60_000);

    expect(page.read()).toContain("Cette conversation est introuvable.");
    expect(page.field()?.value).toBe("Voici la suite");
    expect(server.reads).toBe(reads);
  });

  it("is not read while nobody sees it, and is read once at the return", async () => {
    const { server, page } = await openAnswered();
    const { reads } = server;

    await page.toggle();
    await page.wait(60_000);
    await page.wait(60_000);
    expect(server.reads).toBe(reads);
    server.answer = withStatus("IN_PROGRESS");
    await page.toggle();
    expect(page.read()).toContain("En cours");
    expect(server.reads).toBe(reads + 1);

    await page.setVisible(false);
    await page.wait(60_000);
    expect(server.reads).toBe(reads + 1);
    await page.setVisible(true);
    expect(server.reads).toBe(reads + 2);
    // One reading a minute, not one more for each return.
    await page.wait(60_000);
    expect(server.reads).toBe(reads + 3);
  });

  it("does not take a reply being sent for one of another page", async () => {
    const { server, page } = await openAnswered();
    const late = Promise.withResolvers<Response>();
    server.answer = (_url, init) =>
      init?.method === "POST" ? late.promise : withStatus("IN_PROGRESS")();
    await page.send("Voici la suite");
    await page.wait(60_000);

    late.reject(new TypeError("Failed to fetch"));
    await page.wait(0);

    expect(page.read()).toContain("Connexion perdue.");
    expect(page.read()).not.toContain("Votre message n'est pas parti.");
    expect(page.field()?.value).toBe("Voici la suite");
  });

  it("is no longer read once the person went to another page", async () => {
    const { server, page } = await openAnswered();
    const { reads } = server;

    await page.click("Nouvelle demande");
    await page.wait(60_000);
    await page.setVisible(true);

    expect(server.reads).toBe(reads);
  });
});

// The server takes the message, then does not answer when the conversation is read.
const accepted: FakeFetch = (_url, init) =>
  init?.method === "POST"
    ? Promise.resolve(Response.json({ conversation: "token-of-paul" }, { status: 202 }))
    : isCut();

describe("a message written in the widget", () => {
  it("is sent with the identity the application signed", async () => {
    const asked: Parameters<FakeFetch>[] = [];
    const page = openWidget(
      [],
      (...request) => {
        asked.push(request);
        return accepted(...request);
      },
      { userEmail: "paul@acme.example", userExpires: "1", userSignature: "abc", project: "PORTAL" },
    );
    await page.click("Nouvelle demande");
    await page.send("Panne");

    const [url, init] = asked[0] ?? [];
    expect(url).toBe("https://kira.example/widget/messages");
    const sent = new Headers(init?.headers).get(identityHeader) ?? "";
    expect(Object.fromEntries(new URLSearchParams(sent))).toEqual({
      email: "paul@acme.example",
      expires: "1",
      signature: "abc",
      project: "PORTAL",
    });
  });

  it("stays in its form when the network is cut, to be sent again", async () => {
    const page = openWidget([], isCut);
    await page.click("Nouvelle demande");
    await page.send("Panne");

    expect(page.read()).toContain("Connexion perdue. Vérifiez votre connexion, puis réessayez.");
    expect(page.read()).toContain("Votre adresse e-mail");
  });

  it("is the same message for the server when it is sent again, and another once changed", async () => {
    const ids: unknown[] = [];
    const page = openWidget([], (_url, init) => {
      ids.push(init?.body instanceof FormData ? init.body.get("id") : undefined);
      return isCut();
    });
    await page.click("Nouvelle demande");
    await page.send("Panne");
    await page.send("Panne");
    await page.send("Panne du portail");

    expect(ids).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), ids[0], expect.any(String)]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("tells that it was not sent to someone who went to another page meanwhile", async () => {
    const late = Promise.withResolvers<Response>();
    const page = openWidget(saved, () => late.promise);
    await page.click("Nouvelle demande");
    await page.send("Panne");
    await page.click("Mes demandes");
    late.reject(new TypeError("Failed to fetch"));
    await page.wait(0);

    expect(page.read()).toContain("Votre message n'est pas parti.");
    expect(page.read()).toContain("Ma facture");
  });

  it("does not bring back someone who went to another page once it is sent", async () => {
    const late = Promise.withResolvers<Response>();
    const page = openWidget(saved, () => late.promise);
    await page.click("Nouvelle demande");
    await page.send("Panne");
    await page.click("Mes demandes");
    late.resolve(await accepted("", { method: "POST" }));
    await page.wait(0);

    expect(page.read()).toContain("Ma facture");
    expect(page.read()).not.toContain(lost);
  });

  it("keeps the conversation on the screen when the network is cut after a reply", async () => {
    const server = serverWith(gives(thread(["Ma facture est fausse", "Laquelle ?"], false)));
    const page = await openConversation(server);
    server.answer = accepted;

    await page.send("Celle de mai");

    expect(page.read()).toContain("Laquelle ?");
    expect(page.read()).toContain(lost);
  });

  it("shows the reply at once, then the answer of the agent", async () => {
    const before = ["Le menu ne s'ouvre plus", "Votre demande REQ-0001."];
    const server = serverWith(gives(thread(before, false)));
    const page = await openConversation(server);
    server.answer = (url, init) =>
      init?.method === "POST"
        ? accepted(url, init)
        : gives(thread([...before, "Voici une capture"], true))();

    await page.send("Voici une capture");
    expect(page.read()).toContain("Voici une capture");
    expect(page.read()).toContain("L'agent prépare sa réponse…");

    server.answer = gives(thread([...before, "Voici une capture", "Capture ajoutée."], false));
    await page.wait(5000);
    expect(page.read()).toContain("Capture ajoutée.");
    expect(page.read()).toContain("Répondre");
  });

  it("is listed by its beginning, without cutting an emoji in two", async () => {
    const page = openWidget([], accepted);
    await page.click("Nouvelle demande");
    await page.send(`${"a".repeat(79)}😀 et la suite`);
    await page.click("Mes demandes");

    expect(page.read()).toContain(`${"a".repeat(79)}😀`);
    expect(page.read()).not.toContain("et la suite");
  });

  it("replies in the conversation without changing its name, nor writing its token in an address", async () => {
    const asked: Parameters<FakeFetch>[] = [];
    const page = openWidget(saved, (...request) => {
      asked.push(request);
      return request[1]?.method === "POST"
        ? accepted(...request)
        : gives(thread(["Ma facture est fausse"], false))();
    });
    await page.click("Mes demandes");
    await page.click("Ma facture");
    await page.send("Voici la référence");
    await page.click("Mes demandes");

    expect(asked.map(([url]) => url)).toEqual([
      "https://kira.example/widget/conversation",
      "https://kira.example/widget/conversation/messages",
      "https://kira.example/widget/conversation",
    ]);
    for (const [, init] of asked) {
      expect(new Headers(init?.headers).get(conversationHeader)).toBe("token-of-paul");
    }
    expect(page.read()).toContain("Ma facture");
    expect(page.read()).not.toContain("Voici la référence");
  });

  it("does not take a file the server would refuse", async () => {
    let form: unknown;
    const page = openWidget([], (url, init) => {
      form ??= init?.body;
      return accepted(url, init);
    });
    await page.click("Nouvelle demande");
    const large = new File([new Uint8Array(maxFileBytes + 1)], "film.png");
    await page.send("Panne", [large, new File(["ok"], "capture.png")]);

    const files = form instanceof FormData ? form.getAll("files") : [];
    expect(files.map((file) => (file instanceof File ? file.name : file))).toEqual(["capture.png"]);
  });
});
