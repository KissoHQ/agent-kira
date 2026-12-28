import type { Database } from "../db/client.ts";
import { channelStates } from "../db/schema.ts";

export type ChannelStateRow = typeof channelStates.$inferSelect;
export type ChannelProblem = NonNullable<ChannelStateRow["problem"]>;
export type ChannelReport = Omit<ChannelStateRow, "since" | "seenAt">;

// The server writes at least this often, and is taken for stopped after a few times without a word.
export const channelStatePeriodMs = 30_000;
const silentMs = 4 * channelStatePeriodMs;

export async function saveChannelStates(
  db: Database,
  reports: (ChannelReport & { since: Date })[],
  now = new Date(),
): Promise<void> {
  await db.transaction(async (tx) => {
    for (const { channel, ...report } of reports) {
      const values = { ...report, seenAt: now };
      // Three rows at most, in one transaction.
      // oxlint-disable-next-line no-await-in-loop
      await tx
        .insert(channelStates)
        .values({ channel, ...values })
        .onConflictDoUpdate({ target: channelStates.channel, set: values });
    }
  });
}

export interface ToldState extends ChannelStateRow {
  // The server has not told anything for a while: it is probably stopped.
  isSilent: boolean;
}

export async function listChannelStates(db: Database, now = new Date()): Promise<ToldState[]> {
  const rows = await db.select().from(channelStates);
  return rows.map((row) =>
    Object.assign(row, { isSilent: now.getTime() - row.seenAt.getTime() > silentMs }),
  );
}
