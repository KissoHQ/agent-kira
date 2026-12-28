import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { type AccountCheckOptions, createAccountChecks } from "./account-checks.ts";

const servers: Server[] = [];
const onError = vi.fn<(error: unknown) => void>();

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
  }
  onError.mockClear();
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The server has no port");
  }
  return address.port;
}

const checksWith = (options: Partial<AccountCheckOptions>) =>
  createAccountChecks({ onError, allowClear: true, timeoutMs: 1_000, ...options });

describe("the check of the keys of Slack", () => {
  const keys = { botToken: "xoxb-1", appToken: "xapp-1-A111-2-abc" };
  const right = {
    "auth.test": { ok: true, bot_id: "B1" },
    "apps.connections.open": { ok: true, url: "wss://slack.example/" },
    "bots.info": { ok: true, bot: { app_id: "A111" } },
  };

  // Answers like Slack, and keeps the calls it received.
  async function check(answers: Record<string, object>) {
    const calls: string[] = [];
    const port = await listen(
      createHttpServer((request, response) => {
        const method = request.url?.slice("/api/".length) ?? "";
        calls.push(`${request.method} ${method} ${request.headers.authorization}`);
        response.end(JSON.stringify(answers[method] ?? "not an answer"));
      }),
    );
    const { slack } = checksWith({ slackApi: `http://127.0.0.1:${port}/api/` });
    return { result: await slack(keys), calls };
  }

  it("asks Slack about each key, and opens no connection", async () => {
    const { result, calls } = await check(right);

    expect(result).toEqual({ ok: true, value: undefined });
    expect(calls).toEqual([
      "POST auth.test Bearer xoxb-1",
      "POST apps.connections.open Bearer xapp-1-A111-2-abc",
      "POST bots.info Bearer xoxb-1",
    ]);
  });

  it.each([
    ["the first key", { "auth.test": { ok: false, error: "invalid_auth" } }, "KEY_REFUSED"],
    [
      "the second key",
      { "apps.connections.open": { ok: false, error: "invalid_auth" } },
      "SECOND_KEY_REFUSED",
    ],
    ["a key of another app", { "bots.info": { ok: true, bot: { app_id: "A222" } } }, "OTHER_APP"],
    ["too many calls", { "auth.test": { ok: false, error: "ratelimited" } }, "UNREACHABLE"],
    ["an answer it cannot read", { "auth.test": [] }, "UNREACHABLE"],
  ])("tells %s", async (_case, answers, error) => {
    expect((await check({ ...right, ...answers })).result).toEqual({ ok: false, error });
  });

  it("lets the keys pass when Slack does not tell the app, as without the right to read it", async () => {
    const { result } = await check({
      ...right,
      "bots.info": { ok: false, error: "missing_scope" },
    });

    expect(result.ok).toBe(true);
  });

  it("tells a service that does not answer, and never logs a key", async () => {
    const { slack } = checksWith({ slackApi: "http://127.0.0.1:1/api/" });

    expect(await slack(keys)).toEqual({ ok: false, error: "UNREACHABLE" });
    expect(String(onError.mock.lastCall?.[0])).not.toMatch(/xoxb|xapp/);
  });

  it("does not wait for a service that takes the call and says nothing", async () => {
    const port = await listen(createServer((socket) => socket.unref()));
    const { slack } = checksWith({ slackApi: `http://127.0.0.1:${port}/api/`, timeoutMs: 200 });

    expect(await slack(keys)).toEqual({ ok: false, error: "UNREACHABLE" });
  });
});

describe("the check of a mailbox", () => {
  const account = {
    options: {
      provider: "OTHER" as const,
      address: "demandes@exemple.fr",
      imapHost: "127.0.0.1",
      smtpHost: "127.0.0.1",
    },
    keys: { password: "app-password" },
  };

  interface Answers {
    login?: string;
    status?: string;
    // The answer of the sending server to the password.
    sending?: string;
  }

  // The two servers of a mailbox, which keep the commands they receive.
  async function check({
    login = "OK signed in",
    status = "* STATUS INBOX (UNSEEN 12)\r\n",
    sending = "235 ok",
  }: Answers = {}) {
    const received: string[] = [];
    const imapPort = await listen(
      createServer((socket) => {
        socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => {
          for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
            const [tag, command = ""] = line.split(" ");
            received.push(command);
            if (command === "LOGIN") {
              socket.write(`${tag} ${login}\r\n`);
            } else {
              socket.write(`${command === "STATUS" ? status : ""}${tag} OK done\r\n`);
            }
          }
        });
      }),
    );
    const smtpPort = await listen(
      createServer((socket) => {
        socket.write("220 mail\r\n");
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => {
          const [command = ""] = chunk.toString().split(/[ \r]/);
          received.push(command);
          socket.write(
            `${command === "EHLO" ? "250-mail\r\n250 AUTH PLAIN" : command === "AUTH" ? sending : "250 ok"}\r\n`,
          );
        });
      }),
    );
    return { result: await checksWith({ imapPort, smtpPort }).mailbox(account), received };
  }

  it("signs in to both servers and counts the unread emails, without reading or sending any", async () => {
    const { result, received } = await check();

    expect(result).toEqual({ ok: true, value: { unread: 12 } });
    expect(received).toEqual(expect.arrayContaining(["LOGIN", "STATUS", "AUTH"]));
    expect(received).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/FETCH|STORE|MAIL/)]),
    );
  });

  it.each([
    [
      "a wrong password",
      { login: "NO [AUTHENTICATIONFAILED] Invalid credentials" },
      "MAILBOX_REFUSED",
    ],
    ["a busy server", { login: "NO [UNAVAILABLE] Try again later" }, "MAILBOX_UNREACHABLE"],
    ["a server that hides the number", { status: "" }, "MAILBOX_UNREACHABLE"],
    ["a password refused for sending", { sending: "535 5.7.8 refused" }, "SENDING_REFUSED"],
    ["a sending server that is busy", { sending: "454 4.7.0 later" }, "SENDING_UNREACHABLE"],
  ])("tells %s", async (_case, answers, error) => {
    expect((await check(answers)).result).toEqual({ ok: false, error });
  });

  it("gives up on a server that stays silent", async () => {
    const imapPort = await listen(createServer(() => undefined));

    expect(await checksWith({ imapPort, timeoutMs: 200 }).mailbox(account)).toEqual({
      ok: false,
      error: "MAILBOX_UNREACHABLE",
    });
  });

  it("gives the password to no server without TLS", async () => {
    const received: string[] = [];
    const imapPort = await listen(
      createServer((socket) => {
        socket.write("* OK [CAPABILITY IMAP4rev1] ready\r\n");
        socket.on("error", () => undefined);
        socket.on("data", (chunk) => received.push(chunk.toString("latin1")));
      }),
    );

    const result = await checksWith({ imapPort, allowClear: false }).mailbox(account);

    expect(result).toEqual({ ok: false, error: "MAILBOX_UNREACHABLE" });
    expect(received.join("")).not.toMatch(/LOGIN|AUTHENTICATE|app-password/);
  });
});
