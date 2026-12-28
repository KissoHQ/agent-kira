import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { createMailer, isAddressRefused } from "./mailer.ts";

let server: Server | undefined;

afterEach(() => {
  server?.close();
});

// A mail server that keeps what it receives, and does not offer TLS. It asks to try again later as many
// times as told, and never answers when silent.
async function clearMailServer(
  options: { busyTimes?: number; silent?: boolean; refused?: "MAIL" | "RCPT" } = {},
): Promise<{ port: number; received: string[] }> {
  const received: string[] = [];
  let busyTimes = options.busyTimes ?? 0;
  const started = createServer((socket) => {
    let inBody = false;
    if (options.silent === true) {
      return;
    }
    socket.write("220 mail\r\n");
    socket.on("data", (chunk) => {
      const text = chunk.toString();
      received.push(text);
      if (inBody) {
        inBody = !text.endsWith("\r\n.\r\n");
        socket.write(inBody ? "" : "250 ok\r\n");
      } else if (text.startsWith("EHLO")) {
        socket.write("250-mail\r\n250 AUTH PLAIN\r\n");
      } else if (text.startsWith("AUTH")) {
        socket.write("235 ok\r\n");
      } else if (text.startsWith("MAIL") && busyTimes > 0) {
        busyTimes -= 1;
        socket.write("451 try again later\r\n");
      } else if (options.refused !== undefined && text.startsWith(options.refused)) {
        socket.write("550 refused\r\n");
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
const email = { to: "dana@team.example", subject: "Lien", text: "https://kira.example/link/abc" };

describe("createMailer", () => {
  it("sends an email from KIRA to the person", async () => {
    const { port, received } = await clearMailServer();

    await createMailer({ ...settings, port, allowClear: true }).send(email);

    const sent = received.join("");
    expect(sent).toContain("RCPT TO:<dana@team.example>");
    expect(sent).toContain("From: KIRA <kira@team.example>");
    expect(sent).toContain("https://kira.example/link/abc");
  });

  it("gives neither the password nor the link to a server without TLS", async () => {
    const { port, received } = await clearMailServer();

    await expect(
      createMailer({ ...settings, port, allowClear: false }).send(email),
    ).rejects.toThrow(/ssl/i);

    expect(received.join("")).not.toMatch(/AUTH|DATA|link/);
  });

  it("tries once more when the server asks to come back later", async () => {
    const { port, received } = await clearMailServer({ busyTimes: 1 });

    await createMailer({ ...settings, port, allowClear: true }).send(email);

    expect(received.join("").match(/MAIL FROM/g)).toHaveLength(2);
    expect(received.join("")).toContain("https://kira.example/link/abc");
  });

  it.each([
    ["the person", "RCPT", true],
    ["KIRA", "MAIL", false],
  ] as const)("tells a refused address of %s from the others", async (_, refused, isPerson) => {
    const { port, received } = await clearMailServer({ refused });

    const failure = await createMailer({ ...settings, port, allowClear: true })
      .send(email)
      .catch((error: unknown) => error);

    expect(isAddressRefused(failure)).toBe(isPerson);
    // A refusal for good is not tried again.
    expect(received.join("").match(/MAIL FROM/g)).toHaveLength(1);
  });

  it("gives up a server that does not answer, within the time given", async () => {
    const { port } = await clearMailServer({ silent: true });

    const mailer = createMailer({ ...settings, port, allowClear: true }, 100);

    await expect(mailer.send(email)).rejects.toThrow(/abort|timed out|timeout|greeting/i);
    await expect(mailer.check()).rejects.toThrow(/timed out|timeout|greeting/i);
  });

  it("sends nothing any more once it gave up", async () => {
    const { port, received } = await clearMailServer({ busyTimes: 1 });

    // Given up while waiting for the second try.
    const sending = createMailer({ ...settings, port, allowClear: true }, 500).send(email);

    await expect(sending).rejects.toThrow(/abort/i);
    expect(received.join("").match(/MAIL FROM/g)).toHaveLength(1);
  });

  it("checks the mailbox without sending anything", async () => {
    const { port, received } = await clearMailServer();

    await createMailer({ ...settings, port, allowClear: true }).check();

    expect(received.join("")).toContain("AUTH");
    expect(received.join("")).not.toMatch(/MAIL|DATA/);
  });
});
