import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { conversations, messages, requests } from "../db/schema.ts";
import { formatReference } from "../requests/reference.ts";
import { storableText } from "./storable.ts";

type Channel = (typeof messages.$inferSelect)["channel"];

// How many times a message is handled before the system stops retrying it.
export const maxHandlingAttempts = 3;

export interface UnhandledMessage {
  messageId: string;
  // The message and its conversation, as named by their channel.
  externalId: string;
  conversationExternalId: string;
  sender: string;
  handlingAttempts: number;
}

// The system is done with an inbound message, whatever the outcome, so it is not handled again.
// Its answer, if any, is kept with it until the channel has sent it. False when the message was
// already closed meanwhile, such as by an erasure: its answer must then not be sent.
export async function markHandled(
  db: Database,
  messageId: string,
  reply: string | null = null,
): Promise<boolean> {
  const marked = await db
    .update(messages)
    .set({ handledAt: new Date(), pendingReply: reply && storableText(reply) })
    .where(and(eq(messages.id, messageId), isNull(messages.handledAt)))
    .returning({ id: messages.id });
  return marked.length > 0;
}

// When the system finished handling a message, or undefined while it is not handled. It is kept in
// the database, so the time an answer has been waiting survives a restart.
export async function handledAtOf(db: Database, messageId: string): Promise<Date | undefined> {
  const [row] = await db
    .select({ handledAt: messages.handledAt })
    .from(messages)
    .where(eq(messages.id, messageId));
  return row?.handledAt ?? undefined;
}

// What a channel adapter needs to go on with a stored message.
export interface MessageToResume {
  externalId: string;
  conversationExternalId: string;
  sender: string;
  subject: string | null;
  receivedAt: Date;
  // The system is done with the message, whatever the outcome.
  isHandled: boolean;
  // Its answer, while the channel has not sent it.
  pendingReply: string | null;
  // The original payload without its `source`, the whole text of an email: it can take 33 MB, and
  // the other fields say what is needed to go on.
  raw: unknown;
}

// Loads a stored message to go on with it, or undefined when it is gone. It is read one message at
// a time, and not with the lists below, since many can wait together.
export async function messageToResume(
  db: Database,
  messageId: string,
): Promise<MessageToResume | undefined> {
  const [row] = await db
    .select({
      externalId: messages.externalId,
      conversationExternalId: conversations.externalId,
      sender: messages.sender,
      subject: messages.subject,
      receivedAt: messages.receivedAt,
      isHandled: sql<boolean>`${messages.handledAt} is not null`,
      pendingReply: messages.pendingReply,
      raw: sql<unknown>`${messages.raw} - 'source'`,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(eq(messages.id, messageId));
  return row;
}

// The whole original of an email, in base64, or undefined when it is gone. It can take 33 MB: only for
// what needs every byte, such as the check of a signature.
export async function emailSourceOf(db: Database, messageId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ source: sql<string | null>`${messages.raw} ->> 'source'` })
    .from(messages)
    .where(eq(messages.id, messageId));
  return row?.source ?? undefined;
}

// The reference of the request a message is filed under, as recorded by the system, or undefined.
// Unlike a reference in a text, it cannot name a request the sender did not make.
export async function requestReferenceOf(
  db: Database,
  messageId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ number: requests.number })
    .from(messages)
    .innerJoin(requests, eq(requests.id, messages.requestId))
    .where(eq(messages.id, messageId));
  return row === undefined ? undefined : formatReference(row.number);
}

// The channel sent the answer to the message, or decided not to send it: it is no longer pending.
export async function markReplySent(db: Database, messageId: string): Promise<void> {
  await db.update(messages).set({ pendingReply: null }).where(eq(messages.id, messageId));
}

// Gives up the answers that a channel did not send. A message whose request is filed stays there for the
// team; any other one is no longer handled, so that a person sees it. Gives how many there were.
export async function giveUpReplies(db: Database, channel: Channel): Promise<number> {
  const givenUp = await db
    .update(messages)
    .set({
      pendingReply: null,
      handledAt: sql`case when ${messages.requestId} is null then null else ${messages.handledAt} end`,
    })
    .where(and(eq(messages.channel, channel), isNotNull(messages.pendingReply)))
    .returning({ id: messages.id });
  return givenUp.length;
}

export interface PendingReply {
  messageId: string;
  externalId: string;
  conversationExternalId: string;
  sender: string;
  reply: string;
}

// Answers of handled messages that the channel has not sent yet, oldest first: after a restart,
// the adapter of each channel sends them.
export async function listPendingReplies(db: Database, channel: Channel): Promise<PendingReply[]> {
  const rows = await db
    .select({
      messageId: messages.id,
      externalId: messages.externalId,
      conversationExternalId: conversations.externalId,
      sender: messages.sender,
      reply: messages.pendingReply,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.channel, channel), isNotNull(messages.pendingReply)))
    .orderBy(asc(messages.receivedAt));
  return rows.flatMap((row) => (row.reply === null ? [] : [{ ...row, reply: row.reply }]));
}

// Counts one more attempt to handle the message, and returns how many there have been. It is counted
// before the work starts: a message that stops the whole process is then not handled forever.
export async function countAttempt(db: Database, messageId: string): Promise<number> {
  const [row] = await db
    .update(messages)
    .set({ handlingAttempts: sql`${messages.handlingAttempts} + 1` })
    .where(eq(messages.id, messageId))
    .returning({ attempts: messages.handlingAttempts });
  if (row === undefined) {
    throw new Error(`Message ${messageId} does not exist`);
  }
  return row.attempts;
}

// Takes back an attempt that the server cut to stop as asked, such as for an update: the message has
// nothing to do with it.
export async function forgetAttempt(db: Database, messageId: string): Promise<void> {
  await db
    .update(messages)
    .set({ handlingAttempts: sql`${messages.handlingAttempts} - 1` })
    .where(
      and(eq(messages.id, messageId), isNull(messages.handledAt), gt(messages.handlingAttempts, 0)),
    );
}

// Inbound messages stored but not handled yet, oldest first: after a restart, the adapter of each
// channel handles them again.
export async function listUnhandledMessages(
  db: Database,
  channel: Channel,
): Promise<UnhandledMessage[]> {
  const rows = await db
    .select({
      messageId: messages.id,
      externalId: messages.externalId,
      conversationExternalId: conversations.externalId,
      sender: messages.sender,
      handlingAttempts: messages.handlingAttempts,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(
      and(
        eq(messages.channel, channel),
        eq(messages.direction, "INBOUND"),
        isNull(messages.handledAt),
      ),
    )
    .orderBy(asc(messages.receivedAt));
  return rows;
}
