import {
  type Database,
  getSlackCursor,
  listSlackThreads,
  saveSlackCursor,
  type SlackThread,
} from "@request-agent/core";
import { z } from "zod";

import { retryUntilDone } from "../retry.ts";
import type { Stop } from "../shutdown.ts";
import { isUnreadableHere } from "./errors.ts";

// Slack delivers a message only while the server is connected, and again a few times over some minutes.
// One sent during a longer cut, such as an update or an outage, never comes: at each connection, the
// server reads in Slack what was written since it last received everything.

export interface SlackChannel {
  id: string;
  // A conversation with the agent alone, where every message is for it.
  isDirect: boolean;
  // Another organization takes part in it (Slack Connect), or nothing tells that none does.
  isShared: boolean;
}

export interface SlackHistory {
  // The channels the agent is in, or undefined when the app has no right to list them.
  channels: () => Promise<SlackChannel[] | undefined>;
  // What was written in the channel since that time, without the replies of its threads.
  messages: (channel: string, since: Date) => Promise<unknown[]>;
  // What was written in the thread since that time. Slack can add the message that started it.
  replies: (channel: string, threadTs: string, since: Date) => Promise<unknown[]>;
}

export interface CatchUpOptions {
  history: SlackHistory;
  db: Database;
  workspace: string;
  // Stores the message of an event when it is one for the agent, as if Slack delivered it now. Tells
  // whether it is a new one.
  take: (event: unknown) => Promise<boolean>;
  // Whether messages already received still wait to be stored.
  isWaiting: () => boolean;
  logger: { info: (message: string) => void; error: (message: string, error: unknown) => void };
  retryDelaysMs?: number[] | undefined;
  now?: () => Date;
}

const dayMs = 24 * 60 * 60 * 1000;
// Beyond, a message is too old to be answered as if it had just been written.
const longestCutMs = 30 * dayMs;
// Slack finds a message by its own date, not by the one of its replies: the threads started in these
// days are looked at for new replies, and the older ones when the agent takes part in them.
const recentThreadsMs = 7 * dayMs;
// The clocks of Slack and of this server can differ.
const overlapMs = 5 * 60 * 1000;

const historyMessage = z.looseObject({
  ts: z.string(),
  thread_ts: z.string().optional(),
  latest_reply: z.string().optional(),
});
type HistoryMessage = z.infer<typeof historyMessage>;

const timeOf = (ts: string) => Number(ts) * 1000;

function inOrder(messages: unknown[]): HistoryMessage[] {
  return messages
    .flatMap((message) => {
      const parsed = historyMessage.safeParse(message);
      return parsed.success ? [parsed.data] : [];
    })
    .toSorted((a, b) => timeOf(a.ts) - timeOf(b.ts));
}

// A conversation that is gone, or that the agent left, has nothing more for it.
async function skipWhenGone(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    if (!isUnreadableHere(error)) {
      throw error;
    }
  }
}

export interface CatchUp {
  // To call each time the connection opens.
  connected: () => void;
  stop: Stop;
  // Resolves once everything is read, for the tests.
  idle: () => Promise<void>;
}

export function createCatchUp(options: CatchUpOptions): CatchUp {
  const { history, db, workspace, logger } = options;
  const now = options.now ?? (() => new Date());
  const stopping = new AbortController();
  let wasTold = false;

  // Without the right to list them, the channels where the agent already received a message.
  async function channelsToRead(threads: SlackThread[]): Promise<SlackChannel[]> {
    const listed = await history.channels();
    if (listed !== undefined) {
      return listed;
    }
    if (!wasTold) {
      wasTold = true;
      logger.info(
        "The Slack app cannot list its channels: a message sent while the server is off is only found where the agent already received one, and waits for a person. Install the app again with slack-app-manifest.yaml",
      );
    }
    // The ID of a direct conversation starts with D.
    return [...new Set(threads.map(({ channel }) => channel))].map((id) => ({
      id,
      isDirect: id.startsWith("D"),
      isShared: true,
    }));
  }

  // Takes the messages written since that time, the oldest first. Tells which ones are new.
  async function takeSince(
    channel: SlackChannel,
    messages: HistoryMessage[],
    since: number,
  ): Promise<HistoryMessage[]> {
    const taken: HistoryMessage[] = [];
    for (const message of messages) {
      if (stopping.signal.aborted) {
        break;
      }
      // Slack tells the channel in an event, and not in a message read again.
      const event = {
        ...message,
        channel: channel.id,
        ...(channel.isDirect && { channel_type: "im" }),
        ...(channel.isShared && { is_team_unproved: true }),
      };
      // In their order: a reply is only recognized once the message before it is stored.
      // oxlint-disable-next-line no-await-in-loop
      if (timeOf(message.ts) > since && (await options.take(event))) {
        taken.push(message);
      }
    }
    return taken;
  }

  // Read again as long as a message was found: a reply that Slack delivered just before was not
  // recognized as one to the agent.
  async function readThread(channel: SlackChannel, threadTs: string, since: number): Promise<void> {
    let taken: HistoryMessage[];
    do {
      // oxlint-disable-next-line no-await-in-loop
      const replies = await history.replies(channel.id, threadTs, new Date(since));
      // oxlint-disable-next-line no-await-in-loop
      taken = await takeSince(channel, inOrder(replies), since);
    } while (taken.length > 0 && !stopping.signal.aborted);
  }

  async function readChannel(
    channel: SlackChannel,
    followed: string[],
    { since, recent }: { since: number; recent: number },
  ): Promise<void> {
    const found = inOrder(await history.messages(channel.id, new Date(Math.min(since, recent))));
    const taken = await takeSince(channel, found, since);
    const threads = new Set([
      ...followed,
      ...taken.map((message) => message.thread_ts ?? message.ts),
      ...found.filter((m) => timeOf(m.latest_reply ?? "0") > since).map((message) => message.ts),
    ]);
    for (const threadTs of threads) {
      if (stopping.signal.aborted) {
        return;
      }
      // oxlint-disable-next-line no-await-in-loop
      await skipWhenGone(() => readThread(channel, threadTs, since));
    }
  }

  async function readMissed(connectedAt: Date): Promise<void> {
    const cursor = await getSlackCursor(db, workspace);
    if (cursor === undefined) {
      // The first connection: what was written before was not for this server.
      await saveSlackCursor(db, workspace, connectedAt);
      return;
    }
    const oldest = connectedAt.getTime() - longestCutMs;
    if (cursor.getTime() < oldest) {
      logger.info(
        `Slack was last read on ${cursor.toISOString()}: the messages sent more than 30 days ago are not looked for`,
      );
    }
    const since = Math.max(cursor.getTime(), oldest);
    const recent = connectedAt.getTime() - recentThreadsMs;
    const threads = await listSlackThreads(db);
    const failures: unknown[] = [];
    for (const channel of await channelsToRead(threads)) {
      if (stopping.signal.aborted) {
        return;
      }
      const followed = threads.filter(
        (thread) =>
          thread.channel === channel.id &&
          timeOf(thread.threadTs) <= Math.min(since, recent) &&
          thread.lastMessageAt.getTime() > oldest,
      );
      const older = followed.map(({ threadTs }) => threadTs);
      // A channel that cannot be read does not keep the others waiting.
      // oxlint-disable-next-line no-await-in-loop
      await skipWhenGone(() => readChannel(channel, older, { since, recent })).catch(
        (error: unknown) => {
          failures.push(error);
        },
      );
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} Slack channels could not be read`);
    }
    // Those that still wait are only in memory: the next connection reads them again.
    if (!stopping.signal.aborted && !options.isWaiting()) {
      await saveSlackCursor(db, workspace, new Date(connectedAt.getTime() - overlapMs));
    }
  }

  let connectedAt: Date | undefined;
  let reading: Promise<void> | undefined;

  async function readAll(): Promise<void> {
    for (let at = connectedAt; at !== undefined && !stopping.signal.aborted; at = connectedAt) {
      const since = at;
      connectedAt = undefined;
      // One after the other: a connection opened meanwhile is read next.
      // oxlint-disable-next-line no-await-in-loop
      await retryUntilDone(() => readMissed(since), {
        delaysMs: options.retryDelaysMs,
        stopped: () => stopping.signal.aborted,
        onFailure: (error, attempt) => {
          if (!stopping.signal.aborted) {
            logger.error(
              `The Slack messages missed could not be read, attempt ${attempt}, tried again later`,
              error,
            );
          }
        },
      });
    }
    reading = undefined;
  }

  return {
    connected: () => {
      connectedAt = now();
      reading ??= readAll();
    },
    // What is left is read at the next start.
    stop: () => {
      stopping.abort();
      return Promise.resolve();
    },
    idle: async () => {
      await reading;
    },
  };
}
