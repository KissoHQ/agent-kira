import { createTransport } from "nodemailer";
import { describe, expect, it } from "vitest";

import { isPermanentSmtpError } from "./errors.ts";

// An error as nodemailer reports a reply of the mail server.
const smtpError = (responseCode: number, command: string) =>
  Object.assign(new Error("Message failed"), { responseCode, command });

describe("isPermanentSmtpError", () => {
  it("gives up when the recipient or the message is refused for good", () => {
    expect(isPermanentSmtpError(smtpError(550, "RCPT TO"))).toBe(true);
    expect(isPermanentSmtpError(smtpError(554, "DATA"))).toBe(true);
    // The server repeats the address, which the sender chose.
    const unknown = "550 5.1.1 <550 5.4.5@evil.example> does not exist.";
    expect(
      isPermanentSmtpError(Object.assign(smtpError(550, "RCPT TO"), { response: unknown })),
    ).toBe(true);
  });

  it("gives up on an address that cannot be written to", async () => {
    // Fails before any connection: nothing listens there.
    const transport = createTransport({ host: "127.0.0.1", port: 9 });

    const error: unknown = await transport
      .sendMail({ from: "kira@requests.example", to: "two words@acme example", text: "Bonjour" })
      .catch((reason: unknown) => reason);

    expect(isPermanentSmtpError(error)).toBe(true);
  });

  it("keeps trying on a temporary refusal, a wrong order or a sign-in refused", () => {
    expect(isPermanentSmtpError(smtpError(451, "RCPT TO"))).toBe(false);
    expect(isPermanentSmtpError(smtpError(503, "DATA"))).toBe(false);
    expect(isPermanentSmtpError(smtpError(535, "AUTH PLAIN"))).toBe(false);
    const tooManyToday = "550-5.4.5 Daily user sending limit exceeded.";
    expect(
      isPermanentSmtpError(Object.assign(smtpError(550, "DATA"), { response: tooManyToday })),
    ).toBe(false);
    expect(isPermanentSmtpError(new Error("connect ECONNREFUSED"))).toBe(false);
  });
});
