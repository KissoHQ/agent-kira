import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { createMailer } from "./mailer.ts";

let server: Server | undefined;

afterEach(() => {
  server?.close();
});

// A mail server that keeps what it receives, and does not offer TLS.
async function clearMailServer(): Promise<{ port: number; received: string[] }> {
  const received: string[] = [];
  const started = createServer((socket) => {
    let inBody = false;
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

    await createMailer({ ...settings, port, allowClear: true })(email);

    const sent = received.join("");
    expect(sent).toContain("RCPT TO:<dana@team.example>");
    expect(sent).toContain("From: KIRA <kira@team.example>");
    expect(sent).toContain("https://kira.example/link/abc");
  });

  it("gives neither the password nor the link to a server without TLS", async () => {
    const { port, received } = await clearMailServer();

    await expect(createMailer({ ...settings, port, allowClear: false })(email)).rejects.toThrow(
      /ssl/i,
    );

    expect(received.join("")).not.toMatch(/AUTH|DATA|link/);
  });
});
