import type { Readable } from "node:stream";

import {
  conversationOfMessage,
  conversationSenders,
  dedicatedAddresses,
  type Database,
  emailSourceOf,
  isContactEmail,
  type MessageToResume,
  storeInboundMessage,
  storeOutboundMessage,
  projectsByAddress,
  requestReferenceOf,
  withoutContacts,
} from "@request-agent/core";
import { z } from "zod";

import { createInbox, type Identity, type InboxOptions, type RetryDelays } from "../inbox.ts";
import { createFailureCheck } from "../lasting-failure.ts";
import { isPermanentSmtpError } from "./errors.ts";
import { domainOf, isPublicDomain, mailboxOf, usualAddress } from "./address.ts";
import { messageIds, type ParsedEmail, parseEmail, UnreadableEmailError } from "./parse.ts";
import { checkSender, isAutomatic, type SenderCheck, type TrustSettings } from "./policy.ts";
import { createReplyQuota } from "./reply-quota.ts";
import { standInFor } from "./unreadable.ts";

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
  // Calls the listener for every unread email, then for each new one as it arrives. An email whose
  // listener fails is given again later, before the next ones.
  watch(listener: (mail: ReceivedEmail) => Promise<void>): Promise<void>;
  markSeen(uid: number): Promise<void>;
}

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  inReplyTo: string;
  references: string[];
  // The Message-ID of the answer. The same one for each attempt, so an answer sent twice, such as after
  // a lost connection, is recognized as one email by the mail servers and programs that look at it.
  messageId: string;
}

export interface MailSender {
  send(email: OutgoingEmail): Promise<{ messageId: string }>;
}

// Each answer has a connection of its own to the mail server. One that stays without a word can hold its
// answer for 10 minutes (see connect.ts): the others go out meanwhile.
const answersAtOnce = 4;

export interface EmailAdapterLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface EmailAdapterOptions extends RetryDelays {
  mailbox: Mailbox;
  sender: MailSender;
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: InboxOptions<unknown>["handle"];
  // Address the agent receives and answers from.
  address: string;
  trust: TrustSettings;
  logger: EmailAdapterLogger;
  onStop?: InboxOptions<unknown>["onStop"];
}

// What the agent needs of an email to handle it and to answer it.
type HandledEmail = Pick<
  ParsedEmail,
  "messageId" | "from" | "recipients" | "subject" | "references" | "headers"
>;

const notVerified: SenderCheck = { trust: "UNVERIFIED", forged: false };

// The sender is missing when it could not be checked at reception, or when an earlier version stored
// the email.
const storedFields = z.object({
  headers: z.array(z.object({ key: z.string(), value: z.string() })),
  recipients: z.array(z.string()),
  receivedAt: z.iso.datetime().optional(),
  sender: z.object({ trust: z.enum(["VERIFIED", "UNVERIFIED"]), forged: z.boolean() }).optional(),
  isUnreadable: z.boolean().default(false),
});

// An email as it was read at reception. It is not read again from its source: that takes long for a
// large email, and could fail.
interface StoredEmail extends HandledEmail {
  thread: string;
  receivedAt: Date;
  sender: SenderCheck | undefined;
  // The email could not be read: what is stored only tells the team where to find it.
  isUnreadable: boolean;
}

// Undefined when the original of the email is gone, such as after an erasure.
function storedEmail(stored: MessageToResume): StoredEmail | undefined {
  const fields = storedFields.safeParse(stored.raw);
  if (!fields.success) {
    return undefined;
  }
  const { headers, recipients, sender, isUnreadable } = fields.data;
  const receivedAt = new Date(fields.data.receivedAt ?? stored.receivedAt);
  return {
    messageId: stored.externalId,
    from: stored.sender,
    recipients,
    subject: stored.subject,
    references: messageIds(headers.find(({ key }) => key === "references")?.value),
    headers,
    thread: stored.conversationExternalId,
    receivedAt,
    sender,
    isUnreadable,
  };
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

// The thread an email belongs to, named after its first message. A reply that lost its References
// header is still attached through the message it answers. The sender chooses these headers: an
// email that names a known thread where nobody of its company wrote starts its own thread instead. The
// people of a public mail service, such as Gmail, are not of one company.
async function threadOf(db: Database, email: ParsedEmail): Promise<string> {
  const [root] = email.references;
  let named: string | undefined = root;
  if (named === undefined && email.inReplyTo !== null) {
    named = (await conversationOfMessage(db, "EMAIL", email.inReplyTo)) ?? email.inReplyTo;
  }
  if (named === undefined) {
    return email.messageId;
  }
  const senders = await conversationSenders(db, "EMAIL", named);
  const domain = domainOf(email.from);
  const belongs = (sender: string) =>
    isPublicDomain(domain)
      ? mailboxOf(sender) === mailboxOf(email.from)
      : domainOf(usualAddress(sender)) === domain;
  return senders === undefined || senders.some(belongs) ? named : email.messageId;
}

// Keeps one "Re:" and adds the request reference, so people and mail clients follow the thread. The words
// of the subject may be those of someone else, sent again from the address of the company: a sender who
// is not verified gets none of them, and the others get them without their links.
function replySubject(subject: string | null, reply: string, isVerified: boolean): string {
  const base = isVerified
    ? withoutContacts((subject ?? "").replace(/^(\s*(re|tr|fw|fwd)\s*:\s*)+/i, "").trim())
    : "Votre message";
  const reference = /REQ-\d{1,9}/.exec(reply)?.[0];
  const tagged =
    reference === undefined || base.includes(reference) ? base : `${base} [${reference}]`;
  return `Re: ${tagged}`.trim();
}

// Connects a mailbox to the agent. Each email is stored before it is marked as read, so a read
// email is never lost, then handled in its turn (see inbox.ts).
export async function startEmailAdapter(options: EmailAdapterOptions): Promise<{
  idle: () => Promise<void>;
}> {
  const { db, logger } = options;
  const replies = createReplyQuota();

  interface SentEmail {
    messageId: string;
    subject: string;
    text: string;
  }

  async function send(
    email: HandledEmail,
    answer: { messageId: string; text: string; isVerified: boolean },
  ): Promise<SentEmail> {
    const { messageId, text, isVerified } = answer;
    const subject = replySubject(email.subject, text, isVerified);
    const sent = await options.sender.send({
      to: email.from,
      subject,
      text,
      inReplyTo: email.messageId,
      references: [...email.references, email.messageId],
      messageId: `<answer-${messageId}@${domainOf(options.address)}>`,
    });
    return { messageId: sent.messageId, subject, text };
  }

  async function record(email: StoredEmail, sent: SentEmail): Promise<void> {
    await storeOutboundMessage(db, {
      channel: "EMAIL",
      conversationExternalId: email.thread,
      externalId: sent.messageId,
      sender: options.address,
      subject: sent.subject,
      bodyText: sent.text,
      raw: { to: email.from },
      sentAt: new Date(),
      inReplyTo: email.messageId,
    });
  }

  // What the sender reads, within the rules for them: nothing at an address whose domain failed DMARC,
  // the fixed notice for a sender who is not verified, and a bounded number of emails to one address.
  function answerAs(
    email: StoredEmail,
    messageId: string,
    identity: Identity,
  ): "ANSWER" | "NOTICE" | "NOTHING" {
    if (identity.isForged === true) {
      logger.info(`No answer to message ${messageId}: DMARC failed for the domain of its sender`);
      return "NOTHING";
    }
    if (!replies.take(email.from, identity)) {
      logger.info(
        `No answer to message ${messageId}: its sender, or strangers together, reached the limit of answers`,
      );
      return "NOTHING";
    }
    return identity.trust === "VERIFIED" ? "ANSWER" : "NOTICE";
  }

  // Undefined when the sender cannot be checked now: the check is made again later. The log names the
  // email by its number, and not by its Message-ID, which its sender chose.
  async function checkNow(
    email: HandledEmail,
    mail: Pick<ReceivedEmail, "source" | "receivedAt" | "openWhole">,
    logName: string,
  ): Promise<SenderCheck | undefined> {
    try {
      const ownAddresses = [options.address, ...(await dedicatedAddresses(db, "EMAIL"))];
      const { sender, because } = await checkSender(
        { email, ...mail, ownAddresses },
        options.trust,
      );
      if (because !== undefined) {
        const outcome = sender === undefined ? "could not be checked" : "is not verified";
        logger.info(`The sender of ${logName} ${outcome}: ${because}`);
      }
      return sender;
    } catch (error) {
      logger.error(`The sender of ${logName} could not be checked`, error);
      return undefined;
    }
  }

  async function identityOf(from: string, { trust, forged }: SenderCheck): Promise<Identity> {
    const isKnown = trust === "VERIFIED" && (await isContactEmail(db, from));
    return { trust, isKnown, isForged: forged };
  }

  // When the check was not possible at reception.
  async function checkAgain(email: StoredEmail, messageId: string): Promise<Identity | undefined> {
    const source = Buffer.from((await emailSourceOf(db, messageId)) ?? "", "base64");
    const { receivedAt } = email;
    const sender = await checkNow(email, { source, receivedAt }, `message ${messageId}`);
    return sender && identityOf(email.from, sender);
  }

  const inbox = createInbox<StoredEmail>({
    ...options,
    channel: "EMAIL",
    answersAtOnce,
    // Automatic replies and mailing lists are kept, but neither handled nor answered.
    read: (stored) => {
      const email = storedEmail(stored);
      return email === undefined || isAutomatic(email, options.address) ? undefined : email;
    },
    identify: async ({ from, sender }) => sender && identityOf(from, sender),
    checkAgain,
    isUnreadable: (email) => email.isUnreadable,
    // The address the sender wrote to, when it is dedicated to a project: one forwarded to the agent's
    // mailbox, or the one of the mailbox itself. Never an address they did not write to, whose project
    // may be the one of another client. An email sent to the addresses of several projects names none.
    channelAddress: async ({ recipients }) => {
      const projects = new Map(
        [...(await projectsByAddress(db, "EMAIL"))].map(([address, id]) => [
          address.toLowerCase(),
          id,
        ]),
      );
      const dedicated = recipients.filter((address) => projects.has(address));
      const [address = null] = dedicated;
      return new Set(dedicated.map((each) => projects.get(each))).size > 1 ? null : address;
    },
    answerAs,
    answer: async ({ message: email, messageId, identity, reply }) => {
      // Found again after a restart, when the check of the sender has changed meanwhile.
      if (identity.isForged === true) {
        return undefined;
      }
      const isVerified = identity.trust === "VERIFIED";
      const text = isVerified ? reply : acknowledgementOf(await requestReferenceOf(db, messageId));
      return {
        send: async () => {
          const sent = await send(email, { messageId, text, isVerified });
          return () => record(email, sent);
        },
        isPermanent: isPermanentSmtpError,
      };
    },
  });

  async function store(
    mail: ReceivedEmail,
    email: ParsedEmail,
    isUnreadable: boolean,
  ): Promise<void> {
    if (mail.isCut) {
      logger.info(`Email ${mail.uid} is too large to be read whole: only its beginning was read`);
    }
    if (email.historyKeptBecause !== undefined) {
      logger.info(`Email ${mail.uid} keeps its quoted history: ${email.historyKeptBecause}`);
    }
    const thread = await threadOf(db, email);
    const automatic = !isUnreadable && isAutomatic(email, options.address);
    // An unreadable email has no known sender.
    let sender = isUnreadable ? notVerified : undefined;
    // An automatic email is not handled.
    if (!isUnreadable && !automatic) {
      sender = await checkNow(email, mail, `email ${mail.uid}`);
      // Only the beginning of an email that is cut is stored: its signature cannot be checked later.
      sender ??= mail.isCut ? notVerified : undefined;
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
        isUnreadable,
      },
      isCut: mail.isCut,
      sentAt: email.sentAt ?? mail.receivedAt,
      inReplyTo: email.inReplyTo,
      attachments: email.attachments,
    });
    if (automatic && stored.isNew) {
      logger.info(`Email ${mail.uid} was sent by a program: it is kept, and nobody answers it`);
    }
    inbox.accept(stored.messageId, email.from);
  }

  // The failures of each email, which the mailbox gives again until it is taken.
  const failures = new Map<number, ReturnType<typeof createFailureCheck>>();

  function isLasting(mail: ReceivedEmail, error: unknown): Promise<boolean> {
    const check = failures.get(mail.uid) ?? createFailureCheck(db);
    failures.set(mail.uid, check);
    return check(error);
  }

  // Whether the database refuses this email for good. It throws while it is worth trying again: the
  // mailbox then gives the email again later, before the next ones.
  async function isRefused(mail: ReceivedEmail, email: ParsedEmail): Promise<boolean> {
    try {
      await store(mail, email, false);
      return false;
    } catch (error) {
      if (!(await isLasting(mail, error))) {
        throw error;
      }
      logger.error(`Email ${mail.uid} cannot be stored as it is: it goes to the team`, error);
      return true;
    }
  }

  // Undefined when the email cannot be read, whatever the wait. Any other failure comes from this
  // server: it is thrown, and the mailbox gives the email again later.
  async function read(mail: ReceivedEmail): Promise<ParsedEmail | undefined> {
    try {
      return await parseEmail(mail.source);
    } catch (error) {
      const isUnreadable =
        error instanceof UnreadableEmailError &&
        (!error.wasKilled || (await isLasting(mail, error)));
      if (isUnreadable) {
        logger.error(`Email ${mail.uid} could not be read: it goes to the team`, error);
        return undefined;
      }
      throw error;
    }
  }

  return options.mailbox
    .watch(async (mail) => {
      const email = await read(mail);
      if (email === undefined || (await isRefused(mail, email))) {
        await store(mail, standInFor(mail.source), true);
      }
      failures.delete(mail.uid);
      await options.mailbox.markSeen(mail.uid);
    })
    .then(() => {
      logger.info("Email adapter listening");
      return { idle: () => inbox.idle() };
    });
}
