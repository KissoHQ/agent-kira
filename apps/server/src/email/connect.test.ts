import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";

import type { MailboxCursor } from "@request-agent/core";

import { ImapFlow } from "imapflow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ReceivedEmail } from "./adapter.ts";
import {
  type CursorStore,
  imapMailbox,
  type MailServerSettings,
  maxEmailBytes,
  receptionDate,
  smtpSender,
} from "./connect.ts";
import { parseEmail } from "./parse.ts";

// Runs against the local mail server started by `pnpm db:up`, on the mailbox kept for the tests.
const rootEnvFile = fileURLToPath(new URL("../../../../.env", import.meta.url));
if (existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}
const env = z
  .object({
    TEST_EMAIL_USER: z.string().min(1),
    TEST_EMAIL_PASSWORD: z.string().min(1),
    // Not the EMAIL_ settings of the agent, which may point to a real mailbox such as Gmail.
    TEST_EMAIL_HOST: z.string().default("127.0.0.1"),
    TEST_EMAIL_IMAP_PORT: z.coerce.number().optional(),
    TEST_EMAIL_SMTP_PORT: z.coerce.number().optional(),
    // Ports of the local mail server, as Docker Compose publishes them.
    LOCAL_MAIL_IMAP_PORT: z.coerce.number().default(3143),
    LOCAL_MAIL_SMTP_PORT: z.coerce.number().default(3025),
  })
  .parse(process.env);

const settings: MailServerSettings = {
  user: env.TEST_EMAIL_USER,
  password: env.TEST_EMAIL_PASSWORD,
  address: `${env.TEST_EMAIL_USER}@requests.example`,
  imapHost: env.TEST_EMAIL_HOST,
  imapPort: env.TEST_EMAIL_IMAP_PORT ?? env.LOCAL_MAIL_IMAP_PORT,
  smtpHost: env.TEST_EMAIL_HOST,
  smtpPort: env.TEST_EMAIL_SMTP_PORT ?? env.LOCAL_MAIL_SMTP_PORT,
  secure: false,
};

// A client of the test mailbox, standing for a person or the tests themselves.
async function openTestMailbox(): Promise<ImapFlow> {
  const client = new ImapFlow({
    host: settings.imapHost,
    port: settings.imapPort,
    secure: false,
    auth: { user: settings.user, pass: settings.password },
    logger: false,
  });
  try {
    await client.connect();
  } catch (error) {
    throw new Error("Cannot reach the local mail server. Start it with `pnpm db:up`.", {
      cause: error,
    });
  }
  await client.mailboxOpen("INBOX");
  return client;
}

async function emptyTestMailbox(): Promise<void> {
  const client = await openTestMailbox();
  await client.messageDelete("1:*");
  await client.logout();
}

// Sends an email to the test mailbox and waits until the server has it.
async function deliver(subject: string): Promise<void> {
  const client = await openTestMailbox();
  const before = client.mailbox === false ? 0 : client.mailbox.exists;
  await smtpSender(settings).send({
    to: settings.address,
    subject,
    text: "Le bouton de validation ne fonctionne plus.",
    inReplyTo: "<first@acme.example>",
    references: ["<first@acme.example>"],
    messageId: `<${randomUUID()}@requests.example>`,
  });
  await until(async () => {
    const status = await client.status("INBOX", { messages: true });
    return status !== false && (status.messages ?? 0) > before ? true : undefined;
  });
  await client.logout();
}

// What a person does when they open every email in their mail client.
async function openAllEmails(): Promise<void> {
  const client = await openTestMailbox();
  await client.messageFlagsAdd("1:*", ["\\Seen"]);
  await client.logout();
}

function memoryCursorStore(): CursorStore & { cursor: MailboxCursor | undefined } {
  const store = {
    cursor: undefined as MailboxCursor | undefined,
    load: () => Promise.resolve(store.cursor),
    save: (cursor: MailboxCursor) => {
      store.cursor = cursor;
      return Promise.resolve();
    },
  };
  return store;
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    // Waiting for the server is sequential by nature.
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("The email did not arrive in time");
}

describe("imapMailbox and smtpSender, against the local mail server", { timeout: 20_000 }, () => {
  const received: ReceivedEmail[] = [];
  const mailbox = imapMailbox(settings, { error: () => {} }, memoryCursorStore());
  const sender = smtpSender(settings);

  beforeAll(async () => {
    await emptyTestMailbox();
    await mailbox.watch((mail) => {
      received.push(mail);
      return Promise.resolve();
    });
  });

  afterAll(async () => {
    await mailbox.close();
  });

  it("reads a new email as soon as it arrives, and answers it in its thread", async () => {
    await sender.send({
      to: settings.address,
      subject: "Bouton de validation cassé",
      text: "Le bouton de validation ne fonctionne plus.",
      inReplyTo: "<first@acme.example>",
      references: ["<first@acme.example>"],
      messageId: "<answer-1@requests.example>",
    });

    const mail = await until(() => received[0]);
    const email = await parseEmail(mail.source);

    expect(email).toMatchObject({
      messageId: "<answer-1@requests.example>",
      subject: "Bouton de validation cassé",
      inReplyTo: "<first@acme.example>",
      references: ["<first@acme.example>"],
    });
    expect(email.headers).toContainEqual({ key: "auto-submitted", value: "auto-replied" });
  });

  it("marks an email as read, so it is not read again", async () => {
    const mail = await until(() => received[0]);

    await mailbox.markSeen(mail.uid);

    const client = await openTestMailbox();
    const unseen = await client.search({ seen: false });
    await client.logout();
    expect(unseen).toEqual([]);
  });
});

async function subjectsOf(received: { source: Uint8Array }[]) {
  return Promise.all(received.map(async (mail) => (await parseEmail(mail.source)).subject));
}

// Starts a mailbox like the agent does at startup, keeps what it hands over, then stops it.
async function watchOnce(store: CursorStore, maxBytes = maxEmailBytes) {
  const received: ReceivedEmail[] = [];
  const mailbox = imapMailbox(settings, { error: () => {} }, store, { maxBytes });
  await mailbox.watch((mail) => {
    received.push(mail);
    return Promise.resolve();
  });
  await mailbox.close();
  return received;
}

describe("imapMailbox, after a restart", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await emptyTestMailbox();
  });

  it("hands over an email that a person opened before the agent read it", async () => {
    const store = memoryCursorStore();
    await deliver("Avant l'arrêt");
    expect(await subjectsOf(await watchOnce(store))).toEqual(["Avant l'arrêt"]);
    await openAllEmails();

    await deliver("Ouvert par une personne");
    await openAllEmails();

    expect(await subjectsOf(await watchOnce(store))).toEqual(["Ouvert par une personne"]);
  });

  it("reads only the unread emails on the first start", async () => {
    await deliver("Encore non lu");

    expect(await subjectsOf(await watchOnce(memoryCursorStore()))).toEqual(["Encore non lu"]);
  });

  it("reads only the beginning of an email larger than the limit, and says so", async () => {
    await emptyTestMailbox();
    await deliver("Un e-mail trop gros");
    const [whole] = await watchOnce(memoryCursorStore());
    const size = whole?.source.byteLength ?? 0;

    const [exact] = await watchOnce(memoryCursorStore(), size);
    const [cut] = await watchOnce(memoryCursorStore(), size - 1);

    expect(size).toBeGreaterThan(300);
    expect([whole?.isCut, exact?.isCut, cut?.isCut]).toEqual([false, false, true]);
    expect(cut?.source.byteLength).toBe(size - 1);
    expect([whole?.openWhole, exact?.openWhole]).toEqual([undefined, undefined]);
    // The time the mail server got it, to the second.
    expect(Math.abs(Date.now() - Number(whole?.receivedAt))).toBeLessThan(60_000);
  });

  it("tells when the mail server got the email, and not when it is read", async () => {
    await emptyTestMailbox();
    const received = new Date("2026-10-26T08:00:00Z");
    const client = await openTestMailbox();
    await client.append("INBOX", "From: a@acme.example\r\n\r\nBonjour\r\n", [], received);
    await client.logout();

    const [mail] = await watchOnce(memoryCursorStore());

    expect(mail?.receivedAt).toEqual(received);
  });

  it("gives the whole of an email that is cut, while it is handed over", async () => {
    await emptyTestMailbox();
    await deliver("Un e-mail trop gros");
    const [whole] = await watchOnce(memoryCursorStore());
    const parts: Buffer[] = [];
    const mailbox = imapMailbox(settings, { error: () => {} }, memoryCursorStore(), {
      maxBytes: 100,
    });

    await mailbox.watch(async (mail) => {
      const content = await mail.openWhole?.();
      for await (const part of content ?? []) {
        parts.push(Buffer.from(part));
      }
    });
    await mailbox.close();

    expect(whole?.source.byteLength).toBeGreaterThan(300);
    expect(Buffer.concat(parts).equals(Buffer.from(whole?.source ?? []))).toBe(true);
  });

  it("reads 25 MB of an email at most when it is not told otherwise", async () => {
    await emptyTestMailbox();
    await deliver("Un e-mail");
    const fetchOne = vi.spyOn(ImapFlow.prototype, "fetchOne");

    try {
      await watchOnce(memoryCursorStore());
      expect(fetchOne.mock.calls.map(([, query]) => query)).toEqual([
        expect.objectContaining({ source: { start: 0, maxLength: 25 * 1024 * 1024 + 1 } }),
      ]);
    } finally {
      fetchOne.mockRestore();
    }
  });
});

describe("receptionDate", () => {
  it("reads the date of the mail server, and takes the current time without a valid one", () => {
    const date = new Date("2026-10-26T08:00:00Z");

    expect(receptionDate(date)).toEqual(date);
    expect(receptionDate("26-Oct-2026 08:00:00 +0000")).toEqual(date);
    for (const wrong of [undefined, "yesterday"]) {
      expect(Math.abs(Date.now() - receptionDate(wrong).getTime())).toBeLessThan(10_000);
    }
  });
});

describe("imapMailbox, while an email cannot be stored", { timeout: 30_000 }, () => {
  it("gives the email again until it is stored, even once opened, without passing it", async () => {
    await emptyTestMailbox();
    const store = memoryCursorStore();
    await deliver("Avant la panne");
    await watchOnce(store);
    const before = store.cursor;
    const given: ReceivedEmail[] = [];
    const errors: string[] = [];
    let isDown = true;
    const mailbox = imapMailbox(settings, { error: (message) => errors.push(message) }, store, {
      readRetryDelayMs: 200,
    });

    try {
      await openAllEmails();
      await mailbox.watch((mail) => {
        given.push(mail);
        return isDown ? Promise.reject(new Error("Connection terminated")) : Promise.resolve();
      });
      await deliver("Pendant la panne");
      await until(() => (given.length >= 2 ? true : undefined));
      expect(store.cursor).toEqual(before);
      await openAllEmails();
      // Two failures at least, so the last one is planned after the email was opened.
      const failures = given.length;
      await until(() => (given.length >= failures + 2 ? true : undefined));
      isDown = false;

      const reached = await until(() => (store.cursor === before ? undefined : store.cursor));
      expect(reached.lastUid).toBe(given[0]?.uid);
      expect(new Set(given.map((mail) => mail.uid)).size).toBe(1);
      expect(new Set(errors)).toEqual(new Set(["New emails could not be read, tried again later"]));
    } finally {
      await mailbox.close();
    }
  });
});

describe("imapMailbox, when its connection is lost", { timeout: 30_000 }, () => {
  it("opens it again, and reads the emails that arrived meanwhile", async () => {
    await emptyTestMailbox();
    const opened = vi.spyOn(ImapFlow.prototype, "mailboxOpen");
    const connections: boolean[] = [];
    const given: string[] = [];
    const mailbox = imapMailbox(settings, { error: () => {} }, memoryCursorStore(), {
      onConnection: (isConnected) => connections.push(isConnected),
      reconnectDelayMs: 1000,
    });

    try {
      await mailbox.watch(async ({ source }) => {
        given.push((await parseEmail(source)).subject ?? "");
      });
      const [client] = opened.mock.contexts;
      // As when the network is cut: the mail server says nothing.
      z.instanceof(Socket)
        .parse(Reflect.get(z.instanceof(ImapFlow).parse(client), "socket"))
        .destroy();
      await until(() => (connections.length >= 2 ? true : undefined));
      await deliver("Pendant la coupure");
      await until(() => (given.length === 1 ? true : undefined));

      expect(given).toEqual(["Pendant la coupure"]);
      expect(connections).toEqual([true, false, true]);
    } finally {
      opened.mockRestore();
      await mailbox.close();
    }
  });
});

describe("imapMailbox, while the mail server is unreachable", { timeout: 20_000 }, () => {
  it("keeps trying to open the mailbox, then stops when it is closed", async () => {
    const errors: string[] = [];
    // A port nobody listens on, as a mail server that is down.
    const mailbox = imapMailbox(
      { ...settings, imapPort: 1 },
      { error: (message) => errors.push(message) },
      memoryCursorStore(),
      { retryDelaysMs: [20] },
    );

    const watching = mailbox.watch(() => Promise.resolve());
    await until(() => (errors.length >= 3 ? true : undefined));
    await mailbox.close();
    await watching;

    expect(errors.slice(0, 3)).toEqual([
      "The mailbox could not be opened, attempt 1",
      "The mailbox could not be opened, attempt 2",
      "The mailbox could not be opened, attempt 3",
    ]);
  });

  it("closes each connection whose opening failed, so none stays open on the mail server", async () => {
    const close = vi.spyOn(ImapFlow.prototype, "close");
    const store = memoryCursorStore();
    let failures = 2;
    // The database is down for the first two openings: the place reached cannot be read.
    const failingStore: CursorStore = {
      load: () =>
        failures-- > 0 ? Promise.reject(new Error("Connection terminated")) : store.load(),
      save: (cursor) => store.save(cursor),
    };
    const errors: string[] = [];
    const mailbox = imapMailbox(
      settings,
      { error: (message) => errors.push(message) },
      failingStore,
      { retryDelaysMs: [20] },
    );

    try {
      await mailbox.watch(() => Promise.resolve());

      expect(errors).toEqual([
        "The mailbox could not be opened, attempt 1",
        "The mailbox could not be opened, attempt 2",
      ]);
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      await mailbox.close();
      close.mockRestore();
    }
  });
});
