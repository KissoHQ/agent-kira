import { eq, max, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { conversations, messages, slackCursors } from "../db/schema.ts";

// Until when every message sent to the agent in this workspace was received, or undefined before the
// first connection.
export async function getSlackCursor(db: Database, workspace: string): Promise<Date | undefined> {
  const [row] = await db
    .select({ receivedUntil: slackCursors.receivedUntil })
    .from(slackCursors)
    .where(eq(slackCursors.workspace, workspace));
  return row?.receivedUntil;
}

// Moves the cursor forward, never back.
export async function saveSlackCursor(
  db: Database,
  workspace: string,
  receivedUntil: Date,
): Promise<void> {
  await db
    .insert(slackCursors)
    .values({ workspace, receivedUntil })
    .onConflictDoUpdate({
      target: slackCursors.workspace,
      set: {
        receivedUntil: sql`greatest(${slackCursors.receivedUntil}, excluded.received_until)`,
        updatedAt: new Date(),
      },
    });
}

export interface SlackThread {
  channel: string;
  threadTs: string;
  lastMessageAt: Date;
}

// The threads the agent takes part in, with the time of their last message. A conversation of Slack is
// stored as the ID of its channel and the timestamp of its thread.
export async function listSlackThreads(db: Database): Promise<SlackThread[]> {
  const rows = await db
    .select({ externalId: conversations.externalId, lastMessageAt: max(messages.sentAt) })
    .from(conversations)
    .innerJoin(messages, eq(messages.conversationId, conversations.id))
    .where(eq(conversations.channel, "SLACK"))
    .groupBy(conversations.id);
  return rows.flatMap(({ externalId, lastMessageAt }) => {
    const [channel, threadTs] = externalId.split(":");
    return channel === undefined || threadTs === undefined || lastMessageAt === null
      ? []
      : [{ channel, threadTs, lastMessageAt }];
  });
}
