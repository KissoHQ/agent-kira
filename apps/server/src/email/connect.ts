import type { Readable } from "node:stream";

import { type MailboxCursor, smtpTls } from "@request-agent/core";

import { ImapFlow, type SearchObject } from "imapflow";
import { createTransport } from "nodemailer";

import { retryUntilDone } from "../retry.ts";
import type { Mailbox, MailSender } from "./adapter.ts";

export interface MailServerSettings {
  user: string;
  password: string;
  address: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  // TLS required. False only for the local mail server of the tests.
  secure: boolean;
}

export interface MailLogger {
  error(message: string, error: unknown): void;
}

// Where the mailbox keeps how far it has read, so it goes on from there after a restart.
export interface CursorStore {
  load(): Promise<MailboxCursor | undefined>;
  save(cursor: MailboxCursor): Promise<void>;
}

// The emails to hand over: those that arrived after the cursor, read or not, since a person may
// have opened them in their mail client, and those still unread, such as an email that could not be
// stored before. Without a valid cursor, as on the first start, only the unread ones.
async function emailsToRead(
  client: ImapFlow,
  { uidValidity, uidNext }: { uidValidity: number; uidNext: number },
  cursorStore: CursorStore,
): Promise<number[]> {
  const cursor = await cursorStore.load();
  const found = async (query: SearchObject) => {
    const uids = await client.search(query, { uid: true });
    return Array.isArray(uids) ? uids : [];
  };
  const unseen = await found({ seen: false });
  if (cursor === undefined || cursor.uidValidity !== uidValidity) {
    // Kept before the first of them is read: from an old unread email on, the next reading would take
    // every email that people had already read. If this first reading is cut, an email that a person
    // opens before the next one is left to them.
    await cursorStore.save({ uidValidity, lastUid: uidNext - 1 });
    return unseen;
  }
  // "n:*" also matches the last email when its UID is below n (RFC 9051), hence the filter.
  const arrived = (await found({ uid: `${cursor.lastUid + 1}:*` })).filter(
    (uid) => uid > cursor.lastUid,
  );
  return [...new Set([...unseen, ...arrived])].toSorted((a, b) => a - b);
}

// The most of an email that is read. Gmail lets a person attach 25 MB of files, which take a third
// more once encoded, but most emails take a few kilobytes: beyond this size, the beginning is enough
// to read the message, and the original stays in the mailbox. It bounds the memory of the server.
export const maxEmailBytes = 25 * 1024 * 1024;

// The whole email is asked for in parts of this size, to check the signature of one that is cut.
const wholePartBytes = 1024 * 1024;

// The whole email, read from the mailbox part after part.
async function openWhole(client: ImapFlow, uid: number): Promise<Readable> {
  const { content } = await client.download(String(uid), undefined, {
    uid: true,
    chunkSize: wholePartBytes,
  });
  if (content === undefined) {
    throw new Error(`Email ${uid} is no longer in the mailbox`);
  }
  return content;
}

// When the mail server got the email. A server may give a date that cannot be read.
export function receptionDate(internalDate: Date | string | undefined): Date {
  const date = new Date(internalDate ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

// Wait before reading again the emails that could not be stored.
const defaultReadRetryDelayMs = 60_000;

// Wait before opening again a lost connection, so a mail server that restarts is not flooded.
const defaultReconnectDelayMs = 10_000;

// IDLE starts after this inactivity, instead of 15 s by default, so a new email is read about a
// second after it arrives. The adapter's commands follow each other without pause, so the shorter
// delay does not interrupt them.
const autoIdleDelayMs = 1000;

// Watches the inbox over IMAP. The connection stays in IDLE, so a new email is read as soon as it
// arrives, and it is opened again when the server closes it.
export function imapMailbox(
  settings: MailServerSettings,
  logger: MailLogger,
  cursorStore: CursorStore,
  options: {
    // Told when the mailbox opens, and when its connection is lost.
    onConnection?: (isConnected: boolean) => void;
    // Told each time the mailbox could not be opened.
    onFailure?: (error: unknown) => void;
    // Waits between attempts to open the mailbox; by default from 10 seconds to 5 minutes.
    retryDelaysMs?: number[];
    maxBytes?: number;
    readRetryDelayMs?: number;
    // Wait before opening again a connection that was lost.
    reconnectDelayMs?: number;
  } = {},
): Mailbox & { close: () => Promise<void> } {
  const maxBytes = options.maxBytes ?? maxEmailBytes;
  let client: ImapFlow | undefined;
  let closed = false;
  // Reads the new emails one after the other, whatever triggered the read.
  let reading = Promise.resolve();
  return {
    watch: async (listener) => {
      const readNew = (current: ImapFlow) => {
        const read = async () => {
          if (current.mailbox === false) {
            return;
          }
          const uidValidity = Number(current.mailbox.uidValidity);
          const { uidNext } = current.mailbox;
          const uids = await emailsToRead(current, { uidValidity, uidNext }, cursorStore);
          for (const uid of uids) {
            // The next start reads the others.
            if (closed) {
              return;
            }
            // One byte more tells that an email is larger: some servers only estimate the size they give.
            // oxlint-disable-next-line no-await-in-loop
            const message = await current.fetchOne(
              String(uid),
              { internalDate: true, source: { start: 0, maxLength: maxBytes + 1 } },
              { uid: true },
            );
            if (message !== false && message.source !== undefined) {
              // Emails are handed over one at a time, in the order of the mailbox.
              const isCut = message.source.byteLength > maxBytes;
              // oxlint-disable-next-line no-await-in-loop
              await listener({
                uid,
                source: message.source.subarray(0, maxBytes),
                receivedAt: receptionDate(message.internalDate),
                isCut,
                ...(isCut && { openWhole: () => openWhole(current, uid) }),
              });
            }
            // Saved once the email is handed over: after a crash, it is read again, and the
            // adapter recognizes it by its Message-ID.
            // oxlint-disable-next-line no-await-in-loop
            await cursorStore.save({ uidValidity, lastUid: uid });
          }
        };
        // A failed read does not stop the next ones.
        reading = reading.then(read, read);
        return reading;
      };

      // Reads the emails that just arrived. An email that cannot be stored, such as while the
      // database is down, stops the read before the cursor passes it: it is read again until it is
      // stored, even if a person opened it meanwhile, but for the first reading of a mailbox.
      let isRetryPlanned = false;
      const readArrived = (current: ImapFlow) => {
        if (closed || client !== current || !current.usable) {
          return;
        }
        readNew(current).catch((error: unknown) => {
          logger.error("New emails could not be read, tried again later", error);
          // One retry reads everything that arrived meanwhile.
          if (!isRetryPlanned) {
            isRetryPlanned = true;
            setTimeout(() => {
              isRetryPlanned = false;
              if (client !== undefined) {
                readArrived(client);
              }
            }, options.readRetryDelayMs ?? defaultReadRetryDelayMs);
          }
        });
      };

      // Opens the mailbox, trying again until it opens or the mailbox is closed: the mail server may
      // be unreachable at startup, or after it closed the connection.
      let opening = false;
      const open = async (): Promise<void> => {
        if (opening || closed) {
          return;
        }
        opening = true;
        try {
          await retryUntilDone(connect, {
            delaysMs: options.retryDelaysMs,
            stopped: () => closed,
            onFailure: (error, attempt) => {
              logger.error(`The mailbox could not be opened, attempt ${attempt}`, error);
              options.onFailure?.(error);
            },
          });
        } finally {
          opening = false;
        }
      };

      const connect = async (): Promise<void> => {
        const current = new ImapFlow({
          host: settings.imapHost,
          port: settings.imapPort,
          secure: settings.secure,
          auth: { user: settings.user, pass: settings.password },
          autoIdleDelay: autoIdleDelayMs,
          logger: false,
        });
        current.on("error", (error: unknown) => {
          logger.error("IMAP connection error", error);
        });
        current.on("exists", () => {
          readArrived(current);
        });
        current.on("close", () => {
          // Only the connection in use opens a new one: a connection given up below does not.
          if (closed || client !== current) {
            return;
          }
          options.onConnection?.(false);
          setTimeout(() => {
            void open();
          }, options.reconnectDelayMs ?? defaultReconnectDelayMs);
        });
        try {
          await current.connect();
          await current.mailboxOpen("INBOX");
          client = current;
          options.onConnection?.(true);
          await readNew(current);
        } catch (error) {
          // The next attempt opens a new connection: this one is closed first, so failed attempts,
          // such as while the database is down, do not leave connections open on the mail server.
          if (client === current) {
            client = undefined;
            options.onConnection?.(false);
          }
          current.removeAllListeners("exists");
          current.close();
          throw error;
        }
      };
      await open();
    },
    markSeen: async (uid) => {
      if (client === undefined) {
        throw new Error("The mailbox is not open");
      }
      await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    },
    // Lets the email being read end first.
    close: async () => {
      closed = true;
      await reading.catch(() => {});
      await client?.logout();
    },
  };
}

// How long an answer waits for the mail server.
const smtpTimeoutsMs = {
  // A server that is down: nothing was sent, so the answer can be tried again later.
  opening: 60_000,
  // A server that got the whole email can take 10 minutes to say so (RFC 5321, 4.5.3.2.6). Given up
  // before, the answer would be sent again, and its person would get it twice.
  silence: 10 * 60_000,
};

// Sends the answers over SMTP, threaded under the email they answer.
export function smtpSender(
  settings: MailServerSettings,
  timeoutsMs: typeof smtpTimeoutsMs = smtpTimeoutsMs,
): MailSender {
  const transport = createTransport({
    host: settings.smtpHost,
    port: settings.smtpPort,
    ...smtpTls(settings.smtpPort, !settings.secure),
    auth: { user: settings.user, pass: settings.password },
    connectionTimeout: timeoutsMs.opening,
    greetingTimeout: timeoutsMs.opening,
    socketTimeout: timeoutsMs.silence,
  });
  return {
    send: async (email) => {
      const sent = await transport.sendMail({
        from: settings.address,
        to: email.to,
        subject: email.subject,
        text: email.text,
        inReplyTo: email.inReplyTo,
        references: email.references,
        messageId: email.messageId,
        // Marks the answer as automatic (RFC 3834), so other robots do not answer it back.
        headers: { "Auto-Submitted": "auto-replied" },
      });
      return { messageId: sent.messageId };
    },
  };
}
