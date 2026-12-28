import { createTransport } from "nodemailer";

// The mailbox that sends the links of the accounts, apart from the one the agent reads.
export interface MailerSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  // Only for a mail server on this machine, such as the one of the tests.
  allowClear: boolean;
}

export interface Email {
  to: string;
  subject: string;
  text: string;
}

export type SendEmail = (email: Email) => Promise<void>;

// TLS from the first byte on this port (RFC 8314); on the others, such as 587, the connection must
// switch to TLS before the password is given.
const implicitTlsPort = 465;
// A person waits in front of the page for an invitation to leave: a silent server is given up.
const openingTimeoutMs = 10_000;
const silenceTimeoutMs = 20_000;

export function createMailer(settings: MailerSettings): SendEmail {
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.port === implicitTlsPort,
    requireTLS: !settings.allowClear,
    auth: { user: settings.user, pass: settings.password },
    connectionTimeout: openingTimeoutMs,
    greetingTimeout: openingTimeoutMs,
    socketTimeout: silenceTimeoutMs,
  });
  return async ({ to, subject, text }) => {
    await transport.sendMail({ from: { name: "KIRA", address: settings.from }, to, subject, text });
  };
}
