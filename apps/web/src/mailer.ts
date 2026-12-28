import { setTimeout } from "node:timers/promises";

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

export interface Mailer {
  send: (email: Email) => Promise<void>;
  // Signs in to the mail server without sending anything: fails when no email could leave.
  check: () => Promise<void>;
}

// TLS from the first byte on this port (RFC 8314); on the others, such as 587, the connection must
// switch to TLS before the password is given.
const implicitTlsPort = 465;
// A person may wait in front of the page for an invitation to leave, and a stop waits for the emails
// leaving: a slow server is given up after this time, whatever it does.
export const longestSendMs = 20_000;
const stepTimeoutMs = 8_000;
const retryDelayMs = 2_000;

// The mail server could not be reached, or asks to try again later (4xx, RFC 5321). A wrong password or a
// refused address fails the same the second time.
const passingCodes = new Set(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS"]);
function isPassing(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const { code, responseCode } = error as Error & { code?: string; responseCode?: number };
  return responseCode === undefined
    ? code !== undefined && passingCodes.has(code)
    : responseCode >= 400 && responseCode < 500;
}

// The mail server works, and refuses the address of the person alone: not the one of KIRA, which would
// stop every email.
export const isAddressRefused = (error: unknown): boolean =>
  error instanceof Error && "command" in error && error.command === "RCPT TO";

async function within<T>(work: Promise<T>, limitMs: number): Promise<T> {
  const limit = new AbortController();
  const tooLate = setTimeout(limitMs, undefined, { signal: limit.signal }).then(() => {
    throw new Error(`The mail server did not take the email within ${limitMs / 1000} seconds`);
  });
  try {
    return await Promise.race([work, tooLate]);
  } finally {
    limit.abort();
    tooLate.catch(() => undefined);
  }
}

export function createMailer(settings: MailerSettings, limitMs = longestSendMs): Mailer {
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.port === implicitTlsPort,
    requireTLS: !settings.allowClear,
    auth: { user: settings.user, pass: settings.password },
    connectionTimeout: stepTimeoutMs,
    greetingTimeout: stepTimeoutMs,
    socketTimeout: stepTimeoutMs,
  });
  const sendOnce = ({ to, subject, text }: Email) =>
    transport.sendMail({ from: { name: "KIRA", address: settings.from }, to, subject, text });
  const sendWithRetry = async (email: Email) => {
    try {
      await sendOnce(email);
    } catch (error) {
      if (!isPassing(error)) {
        throw error;
      }
      await setTimeout(retryDelayMs);
      await sendOnce(email);
    }
  };
  return {
    send: (email) => within(sendWithRetry(email), limitMs),
    check: async () => {
      await within(transport.verify(), limitMs);
    },
  };
}
