import { readInTurn, startReader } from "./process.ts";

export interface EmailAttachment {
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export interface ParsedEmail {
  messageId: string;
  inReplyTo: string | null;
  // Message-IDs of the earlier messages of the thread, oldest first.
  references: string[];
  from: string;
  // Every recipient, in To then Cc, lowercased.
  recipients: string[];
  subject: string | null;
  // By the clock of the sender. Undefined when the email gives no date that exists.
  sentAt: Date | undefined;
  // The new part of the message, without the quoted history and the signature.
  text: string;
  // Why the quoted history is still in the text, when it could not be found.
  historyKeptBecause?: string;
  // Header fields in the order of the message: the first ones were added by the last server.
  headers: { key: string; value: string }[];
  attachments: EmailAttachment[];
}

// The Message-IDs of a header such as References, in their order.
export function messageIds(value: string | undefined): string[] {
  return value?.match(/<[^<>\s]+>/g) ?? [];
}

// What the reading process hands over: the email with its whole text, then only what the sender just
// wrote, without the quoted history; or why the email cannot be read.
export type ReadingStep = { email: ParsedEmail } | { newText: string } | { refusedBecause: string };

// The email itself is the cause: reading it again would end the same way. Any other error comes from
// this server, and the email can be read later.
export class UnreadableEmailError extends Error {
  override name = "UnreadableEmailError";
  // The system stopped the reader, such as when the machine lacks memory: the email may be readable.
  readonly wasKilled: boolean;

  constructor(message: string, wasKilled = false) {
    super(message);
    this.wasKilled = wasKilled;
  }
}

export interface ReadingLimits {
  // The longest time to read an email.
  readMs: number;
  // The longest time to find the quoted history, counted once the email is read.
  quoteMs: number;
  // Memory of the reading process for its texts. Beyond, it stops. The bytes of the email and of its
  // files are not counted: the size read of an email bounds them.
  memoryMb: number;
}

export const defaultReadingLimits: ReadingLimits = {
  readMs: 20_000,
  quoteMs: 2000,
  memoryMb: 128,
};

// The program that reads one email.
const emailReader = new URL("parse-process.ts", import.meta.url);

// Reads an email in a process of its own: anyone can write to the agent, and an email made to be slow
// can take seconds or minutes to read, during which the server would answer nobody.
export function parseEmail(
  source: Uint8Array,
  limits: Partial<ReadingLimits> = {},
  program = emailReader,
): Promise<ParsedEmail> {
  return readInTurn(() => readApart(program, source, { ...defaultReadingLimits, ...limits }));
}

async function readApart(
  program: URL,
  source: Uint8Array,
  limits: ReadingLimits,
): Promise<ParsedEmail> {
  let stopReader: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ParsedEmail>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new UnreadableEmailError(`The email could not be read within ${limits.readMs} ms`));
      }, limits.readMs);
      let email: ParsedEmail | undefined;
      // A process that stops while it looks for the quoted history has already given the email.
      const onStopped = (error: Error, wasKilled = false) => {
        if (email === undefined) {
          reject(new UnreadableEmailError(error.message, wasKilled));
        } else {
          resolve({ ...email, historyKeptBecause: `the search failed: ${error.message}` });
        }
      };
      const onStep = (step: ReadingStep) => {
        if ("refusedBecause" in step) {
          onStopped(new Error(step.refusedBecause));
          return;
        }
        if ("newText" in step) {
          if (email !== undefined) {
            resolve({ ...email, text: step.newText });
          }
          return;
        }
        const read = step.email;
        email = read;
        clearTimeout(timer);
        timer = setTimeout(() => {
          resolve({ ...read, historyKeptBecause: `not found within ${limits.quoteMs} ms` });
        }, limits.quoteMs);
      };
      stopReader = startReader(program, { source }, limits.memoryMb, {
        onStep,
        onStopped,
        onNotStarted: reject,
      });
    });
  } finally {
    clearTimeout(timer);
    await stopReader?.();
  }
}
