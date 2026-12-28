import { and, eq, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { attachments, conversations, messages } from "../db/schema.ts";
import { storableText } from "./storable.ts";

type Channel = (typeof messages.$inferSelect)["channel"];

// A message as a channel adapter received or sent it.
export interface ChannelMessage {
  channel: Channel;
  // Slack thread or email thread the message belongs to.
  conversationExternalId: string;
  // Slack message or email Message-ID, unique on its channel.
  externalId: string;
  sender: string;
  subject?: string | null;
  bodyText: string;
  // Original payload, kept to always be able to go back to the source.
  raw: unknown;
  // Only the beginning of the message was read, because of its size.
  isCut?: boolean;
  sentAt: Date;
  inReplyTo?: string | null;
  // Files attached to the message, with where the channel stored the file itself, if it did.
  attachments?: {
    filename: string;
    contentType: string;
    sizeBytes: number;
    storageRef?: string;
  }[];
}

// Texts written outside the system are cut to these lengths when stored, so every later step
// (classification, duplicate search, the model, the web interface) reads a text of bounded size.
// The original payload stays in `raw`, whole but for the emails cut by their size when read.
export const maxBodyTextLength = 10_000;
export const maxSubjectLength = 500;
export const cutMark = " […]";

// The sender of an email that could not be read. Its text gives the address it says it comes from.
export const unreadableSender = "expéditeur inconnu";

const characters = new Intl.Segmenter();
// More than any flag or family of emojis. A letter under thousands of accents, written to disturb, is
// cut like the rest.
const longestCharacter = 64;

// The text, or its beginning followed by a mark when it is longer than the limit.
export function cutText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const end = maxLength - cutMark.length;
  // What a reader sees as one character can take many: a flag, a family of emojis, a letter and its
  // accent. The cut comes before the one it would separate.
  const start = characters.segment(text.slice(0, maxLength)).containing(end)?.index ?? end;
  return `${text.slice(0, end - start > longestCharacter ? end : start).toWellFormed()}${cutMark}`;
}

export interface StoredMessage {
  messageId: string;
  // False when the channel delivered the same message again: it must not be handled twice.
  isNew: boolean;
}

async function storeMessage(
  db: Database,
  message: ChannelMessage,
  direction: "INBOUND" | "OUTBOUND",
): Promise<StoredMessage> {
  const subject =
    message.subject == null ? null : storableText(cutText(message.subject, maxSubjectLength));
  const bodyText = storableText(cutText(message.bodyText, maxBodyTextLength));
  return db.transaction(async (tx) => {
    // The no-op update makes the row come back when the conversation already exists.
    const [conversation] = await tx
      .insert(conversations)
      .values({
        channel: message.channel,
        externalId: message.conversationExternalId,
        subject,
      })
      .onConflictDoUpdate({
        target: [conversations.channel, conversations.externalId],
        set: { externalId: sql`excluded.external_id` },
      })
      .returning({ id: conversations.id });
    if (conversation === undefined) {
      throw new Error("The conversation was not stored");
    }
    const [inserted] = await tx
      .insert(messages)
      .values({
        conversationId: conversation.id,
        channel: message.channel,
        externalId: message.externalId,
        direction,
        sender: message.sender,
        subject,
        bodyText,
        raw: message.raw ?? {},
        isCut: message.isCut ?? false,
        inReplyTo: message.inReplyTo ?? null,
        sentAt: message.sentAt,
      })
      .onConflictDoNothing({ target: [messages.channel, messages.externalId] })
      .returning({ id: messages.id });
    const files = message.attachments ?? [];
    async function storeFiles(messageId: string): Promise<void> {
      await tx.insert(attachments).values(
        files.map((file) => ({
          messageId,
          filename: storableText(file.filename),
          contentType: storableText(file.contentType),
          sizeBytes: file.sizeBytes,
          storageRef: file.storageRef ?? null,
        })),
      );
    }
    if (inserted !== undefined) {
      if (files.length > 0) {
        await storeFiles(inserted.id);
      }
      return { messageId: inserted.id, isNew: true };
    }
    // Slack sends a mention twice, and does not document that both name its files. It proves who sends
    // both; on another channel, the second could be of someone else.
    const canAddFiles = files.length > 0 && message.channel === "SLACK";
    const found = tx
      .select({ id: messages.id, sender: messages.sender })
      .from(messages)
      .where(
        and(eq(messages.channel, message.channel), eq(messages.externalId, message.externalId)),
      );
    // Locked, so an erasure at the same time leaves no file behind.
    const [existing] = await (canAddFiles ? found.for("update") : found);
    if (existing === undefined) {
      throw new Error("The message was neither inserted nor found");
    }
    // An erased message, which lost its sender, gets none back.
    if (canAddFiles && existing.sender === message.sender) {
      const [known] = await tx
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.messageId, existing.id))
        .limit(1);
      if (known === undefined) {
        await storeFiles(existing.id);
      }
    }
    return { messageId: existing.id, isNew: false };
  });
}

// Stores a received message with its conversation. Storing it again returns the same message,
// marked as not new, so a delivery repeated by the channel is handled once.
export function storeInboundMessage(db: Database, message: ChannelMessage): Promise<StoredMessage> {
  return storeMessage(db, message, "INBOUND");
}

// Stores an answer sent by the agent, so the conversation keeps both sides.
export function storeOutboundMessage(
  db: Database,
  message: ChannelMessage,
): Promise<StoredMessage> {
  return storeMessage(db, message, "OUTBOUND");
}

// The conversation a message belongs to, found by the message's ID on its channel. A reply names
// the message it answers, and this gives the thread to attach it to.
export async function conversationOfMessage(
  db: Database,
  channel: Channel,
  messageExternalId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ externalId: conversations.externalId })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.channel, channel), eq(messages.externalId, messageExternalId)));
  return row?.externalId;
}
