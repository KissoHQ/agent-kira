import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  connectionTo,
  createMailer,
  isAddressRefused,
  isEmailRefused,
  type MailerDelays,
  UnconfirmedEmailError,
} from "./mailer.ts";

let server: Server | undefined;

afterEach(() => {
  server?.close();
});

interface Behaviour {
  // Asks to try again later this many times, when the email comes or before greeting.
  busyTimes?: number;
  busyGreetings?: number;
  // Never says a word, or leaves before the first one.
  silent?: boolean;
  leavesAtOnce?: boolean;
  // Stops answering once this command came.
  silentAfter?: "MAIL" | "DATA";
  // Takes the whole email, then says nothing or leaves.
  onceTaken?: "SILENT" | "LEAVES";
  // The answer to one command.
  refusal?: { command: "AUTH" | "MAIL" | "RCPT"; answer: string };
}

// A mail server that keeps what it receives, and does not offer TLS.
async function clearMailServer(
  options: Behaviour = {},
): Promise<{ port: number; received: string[] }> {
  const received: string[] = [];
  let busyTimes = options.busyTimes ?? 0;
  let busyGreetings = options.busyGreetings ?? 0;
  const started = createServer((socket) => {
    let inBody = false;
    if (options.leavesAtOnce === true) {
      socket.end();
    }
    if (options.silent === true || options.leavesAtOnce === true) {
      return;
    }
    if (busyGreetings > 0) {
      busyGreetings -= 1;
      socket.end("421 too many connections\r\n");
      return;
    }
    socket.write("220 mail\r\n");
    socket.on("data", (chunk) => {
      const text = chunk.toString();
      received.push(text);
      if (inBody) {
        inBody = !text.endsWith("\r\n.\r\n");
        if (!inBody && options.onceTaken === "LEAVES") {
          socket.end();
        } else if (!inBody && options.onceTaken === undefined) {
          socket.write("250 ok\r\n");
        }
      } else if (options.silentAfter !== undefined && text.startsWith(options.silentAfter)) {
        return;
      } else if (options.refusal !== undefined && text.startsWith(options.refusal.command)) {
        socket.write(`${options.refusal.answer}\r\n`);
      } else if (text.startsWith("EHLO")) {
        socket.write("250-mail\r\n250 AUTH PLAIN\r\n");
      } else if (text.startsWith("AUTH")) {
        socket.write("235 ok\r\n");
      } else if (text.startsWith("MAIL") && busyTimes > 0) {
        busyTimes -= 1;
        socket.write("451 try again later\r\n");
      } else if (text.startsWith("DATA")) {
        inBody = true;
        socket.write("354 go on\r\n");
      } else {
        socket.write("250 ok\r\n");
      }
    });
    socket.on("error", () => undefined);
  });
  server = started;
  await new Promise<void>((resolve) => {
    started.listen(0, "127.0.0.1", resolve);
  });
  const address = started.address();
  if (address === null || typeof address === "string") {
    throw new Error("The mail server has no port");
  }
  return { port: address.port, received };
}

const settings = {
  host: "127.0.0.1",
  user: "kira@team.example",
  password: "app-password",
  from: "kira@team.example",
};
// Short enough for the tests, and long enough for a busy machine.
const delays: MailerDelays = { sendMs: 5_000, openingMs: 5_000, retryMs: 10 };
const email = { to: "dana@team.example", subject: "Lien", text: "https://kira.example/link/abc" };

describe("createMailer", () => {
  it("sends an email from KIRA to the person", async () => {
    const { port, received } = await clearMailServer();

    await createMailer({ ...settings, port, allowClear: true }).send(email);

    const sent = received.join("");
    expect(sent).toContain("RCPT TO:<dana@team.example>");
    expect(sent).toContain("From: KIRA <kira@team.example>");
    expect(sent).toContain("https://kira.example/link/abc");
    // The agent handles no email sent by a program.
    expect(sent).toContain("Auto-Submitted: auto-generated");
  });

  it.each([
    [465, true],
    [587, false],
  ])("asks for TLS on the port %i of a real server", (port, secure) => {
    expect(connectionTo({ ...settings, port, allowClear: false })).toMatchObject({
      secure,
      requireTLS: true,
    });
  });

  it("gives neither the password nor the link to a server without TLS", async () => {
    const { port, received } = await clearMailServer();

    await expect(
      createMailer({ ...settings, port, allowClear: false }).send(email),
    ).rejects.toThrow(/ssl/i);

    expect(received.join("")).not.toMatch(/AUTH|DATA|link/);
  });

  it.each<[string, Behaviour]>([
    ["asks to come back later", { busyTimes: 1 }],
    ["has too many connections", { busyGreetings: 1 }],
  ])("tries once more when the server %s", async (_, behaviour) => {
    const { port, received } = await clearMailServer(behaviour);

    await createMailer({ ...settings, port, allowClear: true }, delays).send(email);

    expect(received.join("").match(/https:\/\/kira.example\/link\/abc/g)).toHaveLength(1);
  });

  it.each([
    // Nothing listens on this port.
    ["refuses the connection", "127.0.0.1"],
    // Kept for the documentations (RFC 5737): no machine has it.
    ["is not there", "192.0.2.1"],
    ["has no address", "mail.invalid"],
  ])("knows that nothing left when the server %s", async (_, host) => {
    const failure = await createMailer(
      { ...settings, host, port: 1, allowClear: true },
      { ...delays, openingMs: 200 },
    )
      .send(email)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
  });

  it.each<[string, Behaviour]>([
    ["leaves before a word", { leavesAtOnce: true }],
    ["stops before the email", { silentAfter: "MAIL" }],
    ["stops before the content", { silentAfter: "DATA" }],
  ])("knows that nothing left when the server %s", async (_, behaviour) => {
    const { port } = await clearMailServer(behaviour);

    const failure = await createMailer(
      { ...settings, port, allowClear: true },
      { ...delays, sendMs: 1_000 },
    )
      .send(email)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
  });

  it("knows that nothing left when the server cannot prove who it is", async () => {
    // Answers in clear on the port of TLS, as a wrong certificate would fail: before the email.
    const { port, received } = await clearMailServer();
    const failure = await createMailer({ ...settings, port, allowClear: false }, delays)
      .send(email)
      .catch((error: unknown) => error);

    expect(received.join("")).not.toContain("DATA");
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
  });

  it.each<[string, Behaviour["refusal"], boolean]>([
    ["the person", { command: "RCPT", answer: "550 5.1.1 no such user" }, true],
    ["the person, without a reason", { command: "RCPT", answer: "550 no such user" }, true],
    ["the person, at Exchange", { command: "RCPT", answer: "550 5.4.1 access denied" }, true],
    ["KIRA, told late", { command: "RCPT", answer: "553 5.7.1 sender not allowed" }, false],
    ["KIRA, over its quota", { command: "RCPT", answer: "550 5.4.5 daily limit" }, false],
    ["KIRA", { command: "MAIL", answer: "550 5.7.1 sender not allowed" }, false],
  ])("tells a refused address of %s from the others", async (_, refusal, isPerson) => {
    const { port, received } = await clearMailServer({ refusal });

    const failure = await createMailer({ ...settings, port, allowClear: true }, delays)
      .send(email)
      .catch((error: unknown) => error);

    expect(isAddressRefused(failure)).toBe(isPerson);
    expect(isEmailRefused(failure)).toBe(true);
    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
    // A refusal for good is not tried again.
    expect(received.join("").match(/MAIL FROM/g)).toHaveLength(1);
  });

  it("tells a refused password from a refused email", async () => {
    const refusal = { command: "AUTH", answer: "535 5.7.8 wrong password" } as const;
    const { port } = await clearMailServer({ refusal });

    const failure = await createMailer({ ...settings, port, allowClear: true }, delays)
      .send(email)
      .catch((error: unknown) => error);

    expect(isEmailRefused(failure)).toBe(false);
    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
  });

  it.each(["SILENT", "LEAVES"] as const)(
    "never sends again an email the server may have taken: %s",
    async (onceTaken) => {
      const { port, received } = await clearMailServer({ onceTaken });

      const failure = await createMailer(
        { ...settings, port, allowClear: true },
        { ...delays, sendMs: 1_000 },
      )
        .send(email)
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(failure).toBeInstanceOf(UnconfirmedEmailError);
      expect(received.join("").match(/link\/abc/g)).toHaveLength(1);
    },
  );

  it("gives up a server that does not answer", async () => {
    const { port } = await clearMailServer({ silent: true });

    const mailer = createMailer(
      { ...settings, port, allowClear: true },
      { sendMs: 300, openingMs: 100, retryMs: 10 },
    );

    await expect(mailer.send(email)).rejects.toThrow(/abort|timed out|timeout|greeting/i);
    await expect(mailer.check()).rejects.toThrow(/too long|timed out|timeout|greeting/i);
  });

  it("sends nothing any more once it gave up, and tells the first failure", async () => {
    const { port, received } = await clearMailServer({ busyTimes: 1 });

    // Given up while waiting for the second try.
    const failure = await createMailer(
      { ...settings, port, allowClear: true },
      { ...delays, sendMs: 1_000, retryMs: 60_000 },
    )
      .send(email)
      .catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(UnconfirmedEmailError);
    expect(received.join("").match(/MAIL FROM/g)).toHaveLength(1);
  });

  it("checks the mailbox without sending anything", async () => {
    const { port, received } = await clearMailServer();

    await createMailer({ ...settings, port, allowClear: true }).check();

    expect(received.join("")).toContain("AUTH");
    expect(received.join("")).not.toMatch(/MAIL|DATA/);
  });
});
