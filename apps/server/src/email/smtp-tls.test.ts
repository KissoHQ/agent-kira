import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";

import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { smtpSender } from "./connect.ts";

// A certificate that no authority signed, made for these tests alone.
function makeCertificate(): { key: Buffer; cert: Buffer } {
  const folder = mkdtempSync(join(tmpdir(), "kira-smtp-"));
  const [keyFile, certFile] = [join(folder, "key.pem"), join(folder, "cert.pem")];
  try {
    execFileSync(
      "openssl",
      "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=mail.test -addext subjectAltName=IP:127.0.0.1"
        .split(" ")
        .concat("-keyout", keyFile, "-out", certFile),
      { stdio: "ignore" },
    );
    return { key: readFileSync(keyFile), cert: readFileSync(certFile) };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

let certificate: ReturnType<typeof makeCertificate>;
beforeAll(() => {
  certificate = makeCertificate();
});

const usualAuthorities = getCACertificates("default");
const closings: (() => void)[] = [];
afterEach(() => {
  setDefaultCACertificates(usualAuthorities);
  for (const close of closings.splice(0)) {
    close();
  }
});

// A mail server as on port 587, which keeps apart what it reads in clear and over TLS.
async function mailServer(startTls: string) {
  const received = { clear: "", overTls: "" };
  const sockets = new Set<Socket>();
  const answer = (socket: Socket, keep: (text: string) => void) => {
    let isReadingEmail = false;
    socket.on("error", () => {});
    socket.on("data", (data) => {
      const text = data.toString("latin1");
      keep(text);
      if (isReadingEmail) {
        isReadingEmail = !text.endsWith("\r\n.\r\n");
        socket.write(isReadingEmail ? "" : "250 OK\r\n");
      } else if (text.startsWith("EHLO")) {
        socket.write("250-mail.test\r\n250 AUTH PLAIN\r\n");
      } else if (text.startsWith("STARTTLS")) {
        socket.write(`${startTls}\r\n`);
        if (startTls.startsWith("220")) {
          socket.removeAllListeners("data");
          answer(new TLSSocket(socket, { isServer: true, ...certificate }), (more) => {
            received.overTls += more;
          });
        }
      } else if (text.startsWith("DATA")) {
        isReadingEmail = true;
        socket.write("354 Go on\r\n");
      } else {
        socket.write(text.startsWith("AUTH") ? "235 OK\r\n" : "250 OK\r\n");
      }
    });
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    answer(socket, (text) => {
      received.clear += text;
    });
    socket.write("220 mail.test\r\n");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  closings.push(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });
  const { port } = z.object({ port: z.number() }).parse(server.address());
  const send = () =>
    smtpSender({
      user: "agent",
      password: "app-password",
      address: "agent@requests.example",
      imapHost: "127.0.0.1",
      imapPort: 993,
      smtpHost: "127.0.0.1",
      smtpPort: port,
      secure: true,
    }).send({
      to: "alice.martin@acme.example",
      subject: "Panier",
      text: "Bonjour",
      inReplyTo: "<first@acme.example>",
      references: [],
      messageId: "<tls@requests.example>",
    });
  return { received, send };
}

describe("an answer sent through a port that starts in clear, such as 587", () => {
  it("leaves over TLS, the password included", async () => {
    setDefaultCACertificates([...usualAuthorities, certificate.cert.toString()]);
    const { received, send } = await mailServer("220 Go ahead");

    await expect(send()).resolves.toEqual({ messageId: "<tls@requests.example>" });

    expect(received.overTls).toMatch(/AUTH PLAIN .*MAIL FROM.*Bonjour/s);
    expect(received.clear).not.toMatch(/AUTH|MAIL FROM|Bonjour/);
  });

  it.each([
    ["refuses TLS", "502 Not implemented"],
    ["has a certificate that nobody signed", "220 Go ahead"],
  ])("gives neither the password nor the email to a server that %s", async (_case, startTls) => {
    const { received, send } = await mailServer(startTls);

    await expect(send()).rejects.toThrow(/STARTTLS|certificate/i);

    expect(received.clear).toContain("STARTTLS");
    expect(received.clear + received.overTls).not.toMatch(/AUTH|MAIL FROM|Bonjour/);
  });
});
