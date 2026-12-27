import type { Readable } from "node:stream";

import {
  conversationOfMessage,
  conversationSenderDomains,
  createRateLimiter,
  dedicatedAddresses,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  markReplySent,
  type Database,
  emailSourceOf,
  type MessageToResume,
  storeInboundMessage,
  storeOutboundMessage,
  type RateLimit,
  requestReferenceOf,
  type TurnInput,
} from "@request-agent/core";

import { z } from "zod";

import type { HandledMessage } from "../agent/handle-message.ts";
import {
  createReplyDelivery,
  createSerialQueue,
  defaultRetryDelaysMs,
  handleReliably,
  resumeStored,
} from "../reliable-handling.ts";
import { isPermanentSmtpError } from "./errors.ts";
import { messageIds, type ParsedEmail, parseEmail } from "./parse.ts";
import { checkSender, isAutomatic, type SenderCheck, type TrustSettings } from "./policy.ts";

export interface ReceivedEmail {
  uid: number;
  source: Uint8Array;
  // When the receiving server got the email, by its own clock: the sender chooses the other dates.
  receivedAt: Date;
  // The email is larger than what is read of it: the source is only its beginning.
  isCut: boolean;
  // Gives the whole email, for the check of its signature. Only for an email that is cut, and only
  // until the listener is done with it.
  openWhole?: () => Promise<Readable>;
}

// The parts of the mail clients the adapter uses, so tests can replace them.
export interface Mailbox {
  // Calls the listener for every unread email, then for each new one as it arrives.
  watch(listener: (mail: ReceivedEmail) => Promise<void>): Promise<void>;
  markSeen(uid: number): Promise<void>;
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  inReplyTo: string;
  references: string[];
}

export interface MailSender {
  send(email: OutgoingEmail): Promise<{ messageId: string }>;
}

export interface EmailAdapterLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface EmailAdapterOptions {
  mailbox: Mailbox;
  sender: MailSender;
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: (input: TurnInput) => Promise<HandledMessage>;
  // Address the agent receives and answers from.
  address: string;
  trust: TrustSettings;
  logger: EmailAdapterLogger;
  // Waits before handling a failed email again, after the first and second failures.
  retryDelaysMs?: number[];
  // Waits before loading again a stored message that the database could not give.
  unrecordedRetryDelayMs?: number;
  // Waits before sending an answer again when the mail server refused it.
  sendRetryDelaysMs?: number[];
}

// Sent when an email could not even be filed for a person, for example when the database is down.
// The email stays unhandled and is handled again when the server restarts.
export const unavailableReply =
  "Le service est momentanément indisponible et votre message n'a pas pu être traité. Merci de le renvoyer un peu plus tard.";

// What the agent needs of an email to handle it and to answer it.
type HandledEmail = Pick<
  ParsedEmail,
  "messageId" | "from" | "recipients" | "subject" | "references" | "headers"
>;

const notVerified: SenderCheck = { trust: "UNVERIFIED", forged: false };

// An email with the conversation it belongs to and the outcome of the check of its sender.
interface CheckedEmail {
  email: HandledEmail;
  thread: string;
  sender: SenderCheck;
}

// The sender is missing when it could not be checked at reception, or when an earlier version stored
// the email.
const storedFields = z.object({
  headers: z.array(z.object({ key: z.string(), value: z.string() })),
  recipients: z.array(z.string()),
  receivedAt: z.iso.datetime().optional(),
  sender: z.object({ trust: z.enum(["VERIFIED", "UNVERIFIED"]), forged: z.boolean() }).optional(),
});

// An email as it was read at reception. It is not read again from its source: that takes long for a
// large email, and could fail. Undefined when its original is gone, such as after an erasure.
function storedEmail(stored: MessageToResume | undefined) {
  const fields = storedFields.safeParse(stored?.raw);
  if (stored === undefined || !fields.success) {
    return undefined;
  }
  const { headers, recipients, sender } = fields.data;
  const receivedAt = new Date(fields.data.receivedAt ?? stored.receivedAt);
  const email: HandledEmail = {
    messageId: stored.externalId,
    from: stored.sender,
    recipients,
    subject: stored.subject,
    references: messageIds(headers.find(({ key }) => key === "references")?.value),
    headers,
  };
  return { email, thread: stored.conversationExternalId, receivedAt, sender };
}

// The From address of an email that is not verified can be forged, to make the agent write to
// someone else from the domain of the company. Such a sender never gets a text written from their
// message: only this fixed notice, with the reference of the request the system filed the message
// under, never one read in a text, which the sender could have written.
export function acknowledgementOf(reference: string | undefined): string {
  const notice =
    "Bonjour,\n\nNous avons bien reçu votre message. L'équipe va l'examiner et reviendra vers vous si nécessaire.";
  return reference === undefined ? notice : `${notice}\n\nRéférence : ${reference}`;
}

// Answers sent to one address. A verified sender may write often; a sender who is not verified,
// whose address may be someone else's, gets at most one notice a day, so the agent cannot be used to
// send many emails to a victim. These counts also stop a loop with another automatic system.
export const verifiedReplyRate: RateLimit = {
  max: 30,
  windowMs: 60 * 60 * 1000,
  maxKeys: 10_000,
};
export const unverifiedReplyRate: RateLimit = {
  max: 1,
  windowMs: 24 * 60 * 60 * 1000,
  maxKeys: 100_000,
};

// The thread an email belongs to, named after its first message. A reply that lost its References
// header is still attached through the message it answers. The sender chooses these headers: an
// email that names a known thread where nobody of its domain wrote starts its own thread instead.
async function threadOf(db: Database, email: ParsedEmail): Promise<string> {
  const [root] = email.references;
  let named: string | undefined = root;
  if (named === undefined && email.inReplyTo !== null) {
    named = (await conversationOfMessage(db, "EMAIL", email.inReplyTo)) ?? email.inReplyTo;
  }
  if (named === undefined) {
    return email.messageId;
  }
  const domains = await conversationSenderDomains(db, "EMAIL", named);
  const domain = email.from.slice(email.from.lastIndexOf("@") + 1);
  return domains === undefined || domains.includes(domain) ? named : email.messageId;
}

// Keeps one "Re:" and adds the request reference, so people and mail clients follow the thread.
function replySubject(subject: string | null, reply: string): string {
  const base = (subject ?? "").replace(/^(\s*(re|tr|fw|fwd)\s*:\s*)+/i, "").trim();
  const reference = /REQ-\d{1,9}/.exec(reply)?.[0];
  const tagged =
    reference === undefined || base.includes(reference) ? base : `${base} [${reference}]`;
  return `Re: ${tagged}`.trim();
}

// Connects a mailbox to the agent. Each email is stored before it is marked as read, so a read
// email is never lost, then handled one at a time, since the model runs on a CPU.
export async function startEmailAdapter(options: EmailAdapterOptions): Promise<{
  idle: () => Promise<void>;
}> {
  const { db, logger } = options;
  const queue = createSerialQueue((error) => {
    logger.error("An email task failed", error);
  });
  const deliver = createReplyDelivery(db, queue, logger, options.sendRetryDelaysMs);
  const retryDelaysMs = options.retryDelaysMs ?? defaultRetryDelaysMs;
  const verifiedReplies = createRateLimiter(verifiedReplyRate);
  const unverifiedReplies = createRateLimiter(unverifiedReplyRate);

  interface SentEmail {
    messageId: string;
    subject: string;
    text: string;
  }

  async function send(email: HandledEmail, text: string): Promise<SentEmail> {
    const subject = replySubject(email.subject, text);
    const sent = await options.sender.send({
      to: email.from,
      subject,
      text,
      inReplyTo: email.messageId,
      references: [...email.references, email.messageId],
    });
    return { messageId: sent.messageId, subject, text };
  }

  async function record(email: HandledEmail, thread: string, sent: SentEmail): Promise<void> {
    await storeOutboundMessage(db, {
      channel: "EMAIL",
      conversationExternalId: thread,
      externalId: sent.messageId,
      sender: options.address,
      subject: sent.subject,
      bodyText: sent.text,
      raw: { to: email.from },
      sentAt: new Date(),
      inReplyTo: email.messageId,
    });
  }

  // The text to send within the rules for the sender, decided once: nothing to an address whose
  // domain failed DMARC, the fixed notice to a sender who is not verified, and a bounded number of
  // emails to one address. A fixed text of the system, such as the unavailability notice, is sent
  // as it is. Undefined when nothing is sent.
  function answerText(
    email: HandledEmail,
    sender: SenderCheck,
    text: { kind: "agent" | "system"; value: string },
    reference: string | undefined,
  ): string | undefined {
    if (sender.forged) {
      logger.info(`No answer to ${email.messageId}: DMARC failed for the domain of its sender`);
      return undefined;
    }
    const verified = sender.trust === "VERIFIED";
    if (!(verified ? verifiedReplies : unverifiedReplies).take(email.from).allowed) {
      logger.info(`No answer to ${email.messageId}: its sender reached the limit of answers`);
      return undefined;
    }
    return verified || text.kind === "system" ? text.value : acknowledgementOf(reference);
  }

  // Sends the answer kept with a handled email, again later if the mail server refuses it.
  async function answer({ email, thread, sender }: CheckedEmail, messageId: string, reply: string) {
    const reference =
      sender.trust === "VERIFIED" ? undefined : await requestReferenceOf(db, messageId);
    const text = answerText(email, sender, { kind: "agent", value: reply }, reference);
    return deliver({
      messageId,
      send: async () => (text === undefined ? undefined : send(email, text)),
      record: (sent) => record(email, thread, sent),
      isPermanent: isPermanentSmtpError,
    });
  }

  async function process(checked: CheckedEmail, messageId: string): Promise<void> {
    const { email, thread, sender } = checked;
    const ownAddress = options.address.toLowerCase();
    try {
      const outcome = await handleReliably(
        db,
        options.handle,
        {
          messageId,
          trust: sender.trust,
          // An address dedicated to a project, such as one forwarded to the agent's mailbox.
          channelAddress: email.recipients.find((address) => address !== ownAddress) ?? ownAddress,
        },
        retryDelaysMs,
      );
      if (outcome.kind === "retry") {
        logger.error(`Email ${email.messageId} will be handled again`, outcome.error);
        queue.later(outcome.delayMs, () => process(checked, messageId));
        return;
      }
      if (outcome.reply !== null) {
        await answer(checked, messageId, outcome.reply);
      }
    } catch (error) {
      // Nothing could be kept for this email: the notice is sent once, as it is.
      logger.error(`Email ${email.messageId} could not be handled`, error);
      const text = answerText(
        email,
        sender,
        { kind: "system", value: unavailableReply },
        undefined,
      );
      if (text !== undefined) {
        await send(email, text)
          .then((sent) => record(email, thread, sent))
          .catch((replyError: unknown) => {
            logger.error("The unavailability reply could not be sent", replyError);
          });
      }
    }
  }

  // Undefined when the sender cannot be checked now: the check is made again later.
  async function checkNow(
    email: HandledEmail,
    mail: Pick<ReceivedEmail, "source" | "receivedAt" | "openWhole">,
  ): Promise<SenderCheck | undefined> {
    try {
      const ownAddresses = [options.address, ...(await dedicatedAddresses(db, "EMAIL"))];
      const { sender, because } = await checkSender(
        { email, ...mail, ownAddresses },
        options.trust,
      );
      if (because !== undefined) {
        const outcome = sender === undefined ? "could not be checked" : "is not verified";
        logger.info(`The sender of ${email.messageId} ${outcome}: ${because}`);
      }
      return sender;
    } catch (error) {
      logger.error(`The sender of ${email.messageId} could not be checked`, error);
      return undefined;
    }
  }

  // Gives a stored email to the task when its turn comes, with its sender checked. While the sender
  // cannot be checked, the email waits and the next ones go on; after the last attempt, it is handled
  // as one whose sender is not verified, so the team reviews it. The task gets undefined when the
  // original is gone, such as after an erasure.
  function resume(
    messageId: string,
    task: (stored: CheckedEmail | undefined) => Promise<void>,
    attempt = 0,
  ): void {
    const run = async (message: MessageToResume | undefined) => {
      const stored = storedEmail(message);
      if (stored === undefined) {
        await task(undefined);
        return;
      }
      const { email, thread } = stored;
      let { sender } = stored;
      if (sender === undefined) {
        const source = Buffer.from((await emailSourceOf(db, messageId)) ?? "", "base64");
        sender = await checkNow(email, {
          source,
          receivedAt: stored.receivedAt,
        });
      }
      const delayMs = retryDelaysMs[attempt];
      if (sender === undefined && delayMs !== undefined) {
        logger.info(`The sender of ${email.messageId} will be checked again`);
        queue.later(delayMs, async () => {
          resume(messageId, task, attempt + 1);
        });
        return;
      }
      await task({ email, thread, sender: sender ?? notVerified });
    };
    resumeStored({ db, queue, logger }, messageId, run, options.unrecordedRetryDelayMs);
  }

  const resumeHandling = (messageId: string, attempt = 0) => {
    resume(
      messageId,
      async (stored) => {
        await (stored === undefined ? markHandled(db, messageId) : process(stored, messageId));
      },
      attempt,
    );
  };

  async function receive(mail: ReceivedEmail): Promise<void> {
    const email = await parseEmail(mail.source);
    if (mail.isCut) {
      logger.info(`Email ${mail.uid} is too large to be read whole: only its beginning was read`);
    }
    if (email.historyKeptBecause !== undefined) {
      logger.info(`Email ${mail.uid} keeps its quoted history: ${email.historyKeptBecause}`);
    }
    const thread = await threadOf(db, email);
    const automatic = isAutomatic(email, options.address);
    let sender = automatic ? undefined : await checkNow(email, mail);
    // Only the beginning of an email that is cut is stored: its signature cannot be checked later.
    if (mail.isCut && !automatic) {
      sender ??= notVerified;
    }
    const stored = await storeInboundMessage(db, {
      channel: "EMAIL",
      conversationExternalId: thread,
      externalId: email.messageId,
      sender: email.from,
      subject: email.subject,
      bodyText: email.text,
      // The original email, so the request can always go back to the source, and the check of its
      // sender: a company changes the keys that sign its emails, so it cannot be made much later.
      raw: {
        source: Buffer.from(mail.source).toString("base64"),
        headers: email.headers,
        recipients: email.recipients,
        attachments: email.attachments,
        receivedAt: mail.receivedAt.toISOString(),
        sender,
      },
      isCut: mail.isCut,
      sentAt: email.sentAt,
      inReplyTo: email.inReplyTo,
      attachments: email.attachments,
    });
    if (stored.isNew) {
      // Automatic replies and mailing lists are kept, but neither handled nor answered.
      if (automatic) {
        logger.info(`Email ${mail.uid} was sent by a program: it is kept, and nobody answers it`);
        await markHandled(db, stored.messageId);
      } else if (sender === undefined) {
        queue.later(retryDelaysMs[0] ?? 0, async () => {
          resumeHandling(stored.messageId, 1);
        });
      } else {
        queue.push(() => process({ email, thread, sender }, stored.messageId));
      }
    }
    await options.mailbox.markSeen(mail.uid);
  }

  // Emails stored before a restart but never handled are handled first, in their order, after the
  // answers that were kept but not sent yet. Each one is loaded when its turn comes: many emails
  // waiting together do not have to fit in memory.
  async function recoverUnhandled(): Promise<void> {
    const [pending, unhandled] = await Promise.all([
      listPendingReplies(db, "EMAIL"),
      listUnhandledMessages(db, "EMAIL"),
    ]);
    for (const { messageId, reply } of pending) {
      resume(messageId, async (stored) => {
        await (stored === undefined
          ? markReplySent(db, messageId)
          : answer(stored, messageId, reply));
      });
    }
    for (const { messageId } of unhandled) {
      resumeHandling(messageId);
    }
  }

  // A database that is down at startup does not stop the channel: the messages stay unhandled and
  // are handled again at the next start.
  await recoverUnhandled().catch((error: unknown) => {
    logger.error("Unhandled messages could not be resumed", error);
  });

  return options.mailbox
    .watch(async (mail) => {
      try {
        await receive(mail);
      } catch (error) {
        // Left unread, so it is read again at the next start and not lost.
        logger.error(`Email ${mail.uid} could not be stored`, error);
      }
    })
    .then(() => {
      logger.info("Email adapter listening");
      return { idle: queue.idle };
    });
}
