import { Worker } from "node:worker_threads";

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
  // Header fields in the order of the message: the first ones were added by the last server.
  headers: { key: string; value: string }[];
  attachments: EmailAttachment[];
}

// What the reading thread hands over: the email with its whole text, then only what the sender just
// wrote, without the quoted history.
export type ReadingStep = { email: ParsedEmail } | { newText: string };

export interface ReadingLimits {
  // The longest time to read an email.
  readMs: number;
  // The longest time to find the quoted history, counted once the email is read.
  quoteMs: number;
  // Memory of the reading thread for its texts. Beyond, the thread stops and not the server. The
  // bytes of the email and of its files are not counted: the size read of an email bounds them.
  memoryMb: number;
}

export const defaultReadingLimits: ReadingLimits = {
  readMs: 20_000,
  quoteMs: 2000,
  memoryMb: 128,
};

// The end of the last reading, so emails are read one at a time: a large one made to be slow takes
// more than half of the memory of the server.
let lastReading: Promise<unknown> = Promise.resolve();

// Reads an email in a thread of its own: anyone can write to the agent, and some emails take
// minutes to read, such as 100 KB of blank lines, during which the server would answer nobody.
export function parseEmail(
  source: Uint8Array,
  limits: Partial<ReadingLimits> = {},
): Promise<ParsedEmail> {
  const read = () => readInThread(source, { ...defaultReadingLimits, ...limits });
  const reading = lastReading.then(read, read);
  lastReading = reading.catch(() => {});
  return reading;
}

async function readInThread(source: Uint8Array, limits: ReadingLimits): Promise<ParsedEmail> {
  // A copy, handed over to the thread: the caller keeps its own.
  const copy = new Uint8Array(source);
  const thread = new Worker(new URL("parse-worker.ts", import.meta.url), {
    workerData: copy,
    transferList: [copy.buffer],
    // The thread reads what strangers write: it gets none of the secrets of the server.
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<ParsedEmail>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`The email could not be read within ${limits.readMs} ms`));
      }, limits.readMs);
      let email: ParsedEmail | undefined;
      thread.on("message", (step: ReadingStep) => {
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
          resolve(read);
        }, limits.quoteMs);
      });
      // A thread that stops while it looks for the quoted history has already given the email.
      const stopped = (error: unknown) => {
        if (email === undefined) {
          reject(error);
        } else {
          resolve(email);
        }
      };
      thread.on("error", stopped);
      thread.on("exit", () => {
        stopped(new Error("The email was not read: its thread stopped"));
      });
    });
  } finally {
    clearTimeout(timer);
    await thread.terminate();
  }
}
