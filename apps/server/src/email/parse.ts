import { startReader, stopReader } from "./process.ts";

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
  sentAt: Date;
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

// The end of the last reading, so emails are read one at a time: a large one made to be slow takes
// more than half of the memory of the server.
let lastReading: Promise<unknown> = Promise.resolve();

// Reads an email in a process of its own: anyone can write to the agent, and an email made to be slow
// can take seconds or minutes to read, during which the server would answer nobody.
export function parseEmail(
  source: Uint8Array,
  limits: Partial<ReadingLimits> = {},
  program = emailReader,
): Promise<ParsedEmail> {
  const read = () => readApart(program, source, { ...defaultReadingLimits, ...limits });
  const reading = lastReading.then(read, read);
  lastReading = reading.catch(() => {});
  return reading;
}

async function readApart(
  program: URL,
  source: Uint8Array,
  limits: ReadingLimits,
): Promise<ParsedEmail> {
  const reader = startReader(program, { source }, limits.memoryMb);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ParsedEmail>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`The email could not be read within ${limits.readMs} ms`));
      }, limits.readMs);
      let email: ParsedEmail | undefined;
      // A process that stops while it looks for the quoted history has already given the email.
      const stopped = (error: unknown) => {
        if (email === undefined) {
          reject(error);
        } else {
          resolve({ ...email, historyKeptBecause: "the search failed" });
        }
      };
      reader.on("message", (step: ReadingStep) => {
        if ("refusedBecause" in step) {
          stopped(new Error(step.refusedBecause));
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
      });
      reader.on("error", stopped);
      reader.on("exit", (code, signal) => {
        stopped(new Error(`The email was not read: its process stopped (${signal ?? code})`));
      });
    });
  } finally {
    clearTimeout(timer);
    await stopReader(reader);
  }
}
