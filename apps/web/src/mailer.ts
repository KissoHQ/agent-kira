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

export interface MailerDelays {
  // For an email to leave, second try included.
  sendMs: number;
  // For the server to be reached, then to greet; also for a whole check.
  openingMs: number;
  // Before the second try.
  retryMs: number;
}
const usualDelays: MailerDelays = { sendMs: longestSendMs, openingMs: 8_000, retryMs: 2_000 };

// What nodemailer tells about a failure: the answer of the server, with its code and the command it
// answers, or why there was none.
interface SmtpFailure {
  code?: string;
  responseCode?: number;
  response?: string;
  command?: string;
  timeoutType?: string;
  syscall?: string;
}
const failureOf = (error: unknown): SmtpFailure =>
  error instanceof Error ? (error as Error & SmtpFailure) : {};

const isUnreached = ({ code, timeoutType = "", syscall }: SmtpFailure): boolean =>
  code === "EDNS" ||
  syscall === "connect" ||
  ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(timeoutType);

// Whether it is certain that the email did not leave: the server refused it, or was never reached.
// Otherwise the server may have taken it before the connection was lost, or before it was given up.
export function isNotSent(error: unknown): boolean {
  const failure = failureOf(error);
  return failure.responseCode !== undefined || isUnreached(failure);
}

// Worth a second try, which cannot send the email twice: the server was not reached, or asks to come
// back later (4xx, RFC 5321). A wrong password or a refused address fails the same the second time.
function isPassing(error: unknown): boolean {
  const failure = failureOf(error);
  const { responseCode } = failure;
  return responseCode === undefined
    ? isUnreached(failure)
    : responseCode >= 400 && responseCode < 500;
}

// The server signs KIRA in, and refuses the email itself for good.
export function isEmailRefused(error: unknown): boolean {
  const { responseCode = 0, command = "" } = failureOf(error);
  return responseCode >= 500 && ["MAIL FROM", "RCPT TO", "DATA"].includes(command);
}

// The mail server refuses the address or the mailbox of the person alone (RFC 3463). Any other refusal
// at the same step, such as of the address of KIRA, would stop every email.
const recipientRefused = /^\d{3}[ -]5\.(1\.(1|2|3|6|10)|2\.\d+)\b/;
export function isAddressRefused(error: unknown): boolean {
  const { command, response = "" } = failureOf(error);
  return command === "RCPT TO" && recipientRefused.test(response);
}

export const connectionTo = (settings: MailerSettings) => ({
  host: settings.host,
  port: settings.port,
  secure: settings.port === implicitTlsPort,
  requireTLS: !settings.allowClear,
  auth: { user: settings.user, pass: settings.password },
});

export function createMailer(settings: MailerSettings, delays: MailerDelays = usualDelays): Mailer {
  const { sendMs, openingMs, retryMs } = delays;
  const transport = createTransport({
    ...connectionTo(settings),
    connectionTimeout: openingMs,
    greetingTimeout: openingMs,
    socketTimeout: sendMs,
  });
  return {
    // Given up at the limit, second try included. The server may still have taken the email.
    send: async ({ to, subject, text }) => {
      const signal = AbortSignal.timeout(sendMs);
      const sendOnce = () =>
        transport.sendMail({
          from: { name: "KIRA", address: settings.from },
          to,
          subject,
          text,
          // Sent by a program (RFC 3834): no robot answers it, and the agent never handles one that
          // reaches its own mailbox, whose link would open an account.
          headers: { "Auto-Submitted": "auto-generated" },
          signal,
        });
      try {
        await sendOnce();
      } catch (error) {
        if (!isPassing(error)) {
          throw error;
        }
        // Given up before the second try: the first failure is the one that tells what happened.
        await setTimeout(retryMs, undefined, { signal }).catch(() => {
          throw error;
        });
        await sendOnce();
      }
    },
    check: async () => {
      const tooLong = setTimeout(openingMs, undefined, { ref: false }).then(() => {
        throw new Error("The mail server takes too long to sign in");
      });
      await Promise.race([transport.verify(), tooLong]);
    },
  };
}
