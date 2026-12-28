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
  // Fails with an UnconfirmedEmailError when the email may have left, and with any other error when it is
  // certain that it did not.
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

// The server got the whole email, then the connection was lost or it stayed silent: it may have taken it.
export class UnconfirmedEmailError extends Error {
  constructor(cause: unknown) {
    super(
      `The mail server may have taken the email: ${cause instanceof Error ? cause.message : "no answer"}`,
      { cause },
    );
    this.name = "UnconfirmedEmailError";
  }
}

// What nodemailer tells about a failure: the answer of the server, with its code and the command it
// answers, or why there was none.
interface SmtpFailure {
  code?: string;
  responseCode?: number;
  response?: string;
  command?: string;
}
const failureOf = (error: unknown): SmtpFailure =>
  error instanceof Error ? (error as Error & SmtpFailure) : {};

// Worth a second try: the mail server could not be reached, or asks to come back later (4xx, RFC 5321). A
// wrong password or a refused address fails the same the second time, and an email that may have left
// would be received twice.
const passingCodes = new Set(["ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS"]);
function isPassing(error: unknown): boolean {
  const { code = "", responseCode } = failureOf(error);
  return responseCode === undefined
    ? passingCodes.has(code)
    : responseCode >= 400 && responseCode < 500;
}

// The mail server refused the login or the password, and would refuse them again: a passing trouble of the
// server is told by a 4xx answer (RFC 4954).
export function isSignInRefused(error: unknown): boolean {
  const { code, responseCode = 535 } = failureOf(error);
  return code === "EAUTH" && responseCode >= 500;
}

// The server signs KIRA in, and refuses the email itself, for good or for now.
export function isEmailRefused(error: unknown): boolean {
  const { responseCode, command = "" } = failureOf(error);
  return responseCode !== undefined && ["MAIL FROM", "RCPT TO", "DATA"].includes(command);
}

// Reasons that would stop every email, even when they come in answer to the address of the person
// (RFC 3463): the address of KIRA (1.7, 1.8), the server itself (3, 5), its network but for an address
// it does not know (4), or its rules, such as who may send (6, 7).
const refusedForAll = /^\d{3}[ -][45]\.(1\.[78]|[3567]\.\d+|4\.(?!1\b)\d+)\b/;
// The mail server refuses the address or the mailbox of this person alone.
export function isAddressRefused(error: unknown): boolean {
  const { command, response = "" } = failureOf(error);
  return command === "RCPT TO" && !refusedForAll.test(response);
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
  const server = {
    ...connectionTo(settings),
    connectionTimeout: openingMs,
    greetingTimeout: openingMs,
    socketTimeout: sendMs,
  };

  async function sendOnce({ to, subject, text }: Email, signal: AbortSignal): Promise<void> {
    // Nodemailer gives the same error before and after the server got the email. It logs when the whole
    // content was handed over: before that, the server cannot have taken it.
    let isHandedOver = false;
    const logger = {
      info: (entry: { tnx?: string } | undefined) => {
        isHandedOver ||= entry?.tnx === "message";
      },
    };
    try {
      await createTransport({ ...server, logger }).sendMail({
        from: { name: "KIRA", address: settings.from },
        to,
        subject,
        text,
        // Sent by a program (RFC 3834): no robot answers it, and the agent never handles one that reaches
        // its own mailbox, whose link would open an account.
        headers: { "Auto-Submitted": "auto-generated" },
        signal,
      });
    } catch (error) {
      const isAnswered = failureOf(error).responseCode !== undefined;
      throw isHandedOver && !isAnswered ? new UnconfirmedEmailError(error) : error;
    }
  }

  return {
    // Given up at the limit, second try included.
    send: async (email) => {
      const signal = AbortSignal.timeout(sendMs);
      try {
        await sendOnce(email, signal);
      } catch (error) {
        if (!isPassing(error)) {
          throw error;
        }
        // Given up before the second try: the first failure is the one that tells what happened.
        await setTimeout(retryMs, undefined, { signal }).catch(() => {
          throw error;
        });
        await sendOnce(email, signal);
      }
    },
    check: async () => {
      const tooLong = setTimeout(openingMs, undefined, { ref: false }).then(() => {
        throw new Error("The mail server takes too long to sign in");
      });
      await Promise.race([createTransport(server).verify(), tooLong]);
    },
  };
}
