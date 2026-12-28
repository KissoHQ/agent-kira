import { and, desc, eq, inArray, max, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { conversations, messages, requests, slackCursors } from "../db/schema.ts";
import { openStatuses } from "../requests/status.ts";

// Until when every message sent to the agent in this workspace was received, or undefined before the
// first connection.
export async function getSlackCursor(db: Database, workspace: string): Promise<Date | undefined> {
  const [row] = await db
    .select({ receivedUntil: slackCursors.receivedUntil })
    .from(slackCursors)
    .where(eq(slackCursors.workspace, workspace));
  return row?.receivedUntil;
}

// The workspace the agent was connected to last, or undefined before the first connection.
export async function lastSlackWorkspace(db: Database): Promise<string | undefined> {
  const [row] = await db
    .select({ workspace: slackCursors.workspace })
    .from(slackCursors)
    .orderBy(desc(slackCursors.receivedUntil))
    .limit(1);
  return row?.workspace;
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
  // Whether a request it is about still waits for the team.
  isOpen: boolean;
}

// The threads the agent takes part in, with the time of their last message. A conversation of Slack is
// stored as the ID of its channel and the timestamp of its thread.
export async function listSlackThreads(db: Database): Promise<SlackThread[]> {
  const rows = await db
    .select({
      externalId: conversations.externalId,
      lastMessageAt: max(messages.sentAt),
      isOpen: sql<boolean>`coalesce(bool_or(${inArray(requests.status, [...openStatuses])}), false)`,
    })
    .from(conversations)
    .innerJoin(messages, eq(messages.conversationId, conversations.id))
    .leftJoin(requests, eq(requests.id, messages.requestId))
    .where(eq(conversations.channel, "SLACK"))
    .groupBy(conversations.id);
  return rows.flatMap(({ externalId, lastMessageAt, isOpen }) => {
    const [channel, threadTs] = externalId.split(":");
    return channel === undefined || threadTs === undefined || lastMessageAt === null
      ? []
      : [{ channel, threadTs, lastMessageAt, isOpen }];
  });
}

// Whether an event of Slack, which gives the team of its sender, already showed this person as a member
// of the workspace. The ID of a person is their own in all of Slack.
export async function isKnownSlackMember(
  db: Database,
  user: string,
  teamId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.channel, "SLACK"),
        eq(messages.direction, "INBOUND"),
        eq(messages.sender, user),
        sql`coalesce(${messages.raw}->>'user_team', ${messages.raw}->>'team') = ${teamId}`,
        // A message read again shows only what was deduced from its channel.
        sql`not ${messages.raw} ? 'is_read_again'`,
      ),
    )
    .limit(1);
  return row !== undefined;
}
