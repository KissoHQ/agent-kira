import {
  type Database,
  describeError,
  getSlackCursor,
  isKnownSlackMember,
  listSlackThreads,
  saveSlackCursor,
  type SlackThread,
} from "@request-agent/core";
import { z } from "zod";

import { retryUntilDone } from "../retry.ts";
import type { Stop } from "../shutdown.ts";
import { isMissingRight, isUnknownPerson, isUnreadableHere } from "./errors.ts";

// Slack delivers a message only while the server is connected, and again a few times over some minutes.
// One sent during a longer cut, such as an update or an outage, never comes: at each connection, the
// server reads in Slack what was written since it last received everything.

export interface SlackChannel {
  id: string;
  // A conversation with the agent alone, where every message is for it.
  isDirect: boolean;
  // Slack says that only this workspace takes part in it. False when nothing tells it.
  isInternal: boolean;
}

// Each list comes page by page, so a busy channel is not held in memory. Leaving a loop on it stops the
// reading.
export interface SlackHistory {
  // The channels the agent is in, or undefined when the app has no right to list them.
  channels: () => Promise<SlackChannel[] | undefined>;
  // What was written in the channel since that time, the newest first, without the replies of its
  // threads.
  messages: (channel: string, since: Date) => AsyncIterable<unknown[]>;
  // What was written in the thread since that time. Slack can add the message that started it.
  replies: (channel: string, threadTs: string, since: Date) => AsyncIterable<unknown[]>;
  // The workspace this person belongs to, or undefined when Slack does not tell it.
  teamOf: (user: string) => Promise<string | undefined>;
}

export interface CatchUpOptions {
  history: SlackHistory;
  db: Database;
  // The workspace of the agent.
  teamId: string;
  // Whether this message can be one for the agent: the others are not kept in memory.
  canBeForAgent: (event: unknown) => boolean;
  // Whether this message is one for the agent, once those before it are stored.
  isForAgent: (event: unknown) => Promise<boolean>;
  // Stores the message of an event when it is one for the agent, as if Slack delivered it now. Tells
  // whether it is a new one.
  take: (event: unknown) => Promise<boolean>;
  // Whether messages already received still wait to be stored.
  isWaiting: () => boolean;
  logger: { info: (message: string) => void; error: (message: string, error: unknown) => void };
  // What was written before is left to the team, such as while Slack was unplugged on purpose.
  answersSince?: Date | null;
  retryDelaysMs?: number[] | undefined;
  holdMs?: number | undefined;
  now?: () => Date;
}

const dayMs = 24 * 60 * 60 * 1000;
// Beyond, a message is too old to be answered as if it had just been written.
const longestCutMs = 30 * dayMs;
// Slack finds a message by its own date, not by the one of its replies: the threads are found by
// reading this many pages of each channel, its last 10,000 messages.
const maxThreadPages = 50;
// Slack refuses zero.
const firstTime = new Date(1000);
// Longest wait of a message found while the rest is read: a large workspace can take many minutes.
const defaultHoldMs = 60_000;
// The clocks of Slack and of this server can differ.
const overlapMs = 5 * 60 * 1000;

// What the agent needs of a message read again. Slack adds what others did since, such as who replied
// and who reacted: it is not kept.
const historyMessage = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  user: z.string().optional(),
  text: z.string().optional(),
  ts: z.string(),
  thread_ts: z.string().optional(),
  files: z.array(z.unknown()).optional(),
});
type HistoryMessage = z.infer<typeof historyMessage>;

const startOfThread = z.object({ ts: z.string(), latest_reply: z.string().optional() });

const timeOf = (ts: string) => Number(ts) * 1000;

// Those of the page that have the expected form.
const readable = <T>(schema: z.ZodType<T>, page: unknown[]): T[] =>
  page.flatMap((message) => {
    const parsed = schema.safeParse(message);
    return parsed.success ? [parsed.data] : [];
  });

// The event Slack would have sent for this message, without the team of its sender. It is marked: only
// a real event proves the team of someone.
const eventOf = (channel: SlackChannel, message: HistoryMessage) => ({
  ...message,
  channel: channel.id,
  ...(channel.isDirect && { channel_type: "im" }),
  is_read_again: true,
});

interface FoundMessage {
  channel: SlackChannel;
  message: HistoryMessage;
}

interface Thread {
  channel: SlackChannel;
  threadTs: string;
}

export interface CatchUp {
  // To call each time the connection opens.
  connected: () => void;
  stop: Stop;
  // Resolves once everything is read, for the tests.
  idle: () => Promise<void>;
}

export function createCatchUp(options: CatchUpOptions): CatchUp {
  const { history, db, teamId, logger } = options;
  const now = options.now ?? (() => new Date());
  const holdMs = options.holdMs ?? defaultHoldMs;
  const stopping = new AbortController();
  const told = new Set<string>();

  function tellOnce(message: string): void {
    if (!told.has(message)) {
      told.add(message);
      logger.info(message);
    }
  }

  // Without the right to list them, the channels where the agent already received a message.
  async function channelsToRead(): Promise<SlackChannel[]> {
    const listed = await history.channels();
    if (listed !== undefined) {
      return listed;
    }
    tellOnce(
      "The Slack app cannot list its channels: a message sent while the server is off is only found where the agent already received one. Install the app again with slack-app-manifest.yaml",
    );
    const known = new Set((await listSlackThreads(db)).map(({ channel }) => channel));
    // The ID of a direct conversation starts with D.
    return [...known].map((id) => ({ id, isDirect: id.startsWith("D"), isInternal: false }));
  }

  // Slack documents the team of the sender in an event, not in a message read again: the sender is of this
  // workspace when no one else can write there, when an event already said so, or when Slack answers so.
  async function isMember(channel: SlackChannel, user: string | undefined): Promise<boolean> {
    if (user === undefined) {
      return false;
    }
    if ((channel.isInternal && !channel.isDirect) || (await isKnownSlackMember(db, user, teamId))) {
      return true;
    }
    try {
      return (await history.teamOf(user)) === teamId;
    } catch (error) {
      if (!isUnknownPerson(error)) {
        throw error;
      }
      if (isMissingRight(error)) {
        tellOnce(
          "The Slack app cannot read the workspace of a person: someone who writes for the first time while the server is off waits for the team. Install the app again with slack-app-manifest.yaml",
        );
      }
      return false;
    }
  }

  // The threads of the channel with a reply since that time.
  async function threadsToRead(
    channel: SlackChannel,
    known: SlackThread[],
    { since, oldest }: { since: number; oldest: number },
  ): Promise<string[]> {
    const active: string[] = [];
    let readUntil = 0;
    let pages = 0;
    for await (const page of history.messages(channel.id, firstTime)) {
      const starts = readable(startOfThread, page);
      active.push(
        ...starts
          .filter((message) => timeOf(message.latest_reply ?? "0") > since)
          .map(({ ts }) => ts),
      );
      pages += 1;
      if (stopping.signal.aborted) {
        break;
      }
      if (pages === maxThreadPages) {
        readUntil = Math.min(...starts.map(({ ts }) => timeOf(ts)));
        break;
      }
    }
    // The threads started before are not in what was read: one call for each, so only for those that
    // someone can still go on with.
    const older = known.filter(
      ({ channel: id, threadTs, lastMessageAt, isOpen }) =>
        id === channel.id &&
        timeOf(threadTs) <= readUntil &&
        (isOpen || lastMessageAt.getTime() > oldest),
    );
    return [...new Set([...active, ...older.map(({ threadTs }) => threadTs)])];
  }

  // Reads the channels that are not done yet, and adds to them those read to the end.
  async function readMissed(connectedAt: Date, done: Set<string>): Promise<void> {
    const receivedUntil = await getSlackCursor(db, teamId);
    if (receivedUntil === undefined) {
      // The first connection: what was written before was not for this server.
      await saveSlackCursor(db, teamId, connectedAt);
      return;
    }
    const cursor = new Date(
      Math.max(receivedUntil.getTime(), options.answersSince?.getTime() ?? 0),
    );
    const oldest = connectedAt.getTime() - longestCutMs;
    if (cursor.getTime() < oldest) {
      logger.info(
        `Slack was last read on ${cursor.toISOString()}: the messages sent more than 30 days ago are not looked for`,
      );
    }
    const since = Math.max(cursor.getTime(), oldest);
    const failures = new Map<string, unknown>();
    let found: FoundMessage[] = [];
    let heldSince = performance.now();
    // The threads where a message was taken. Slack may have delivered a reply just before: it was not
    // recognized then as one to the agent, so they are read again.
    const toReadAgain = new Map<string, Thread>();
    const members = new Map<string, boolean>();
    // The channels where Slack failed to tell who wrote: their next messages wait, to keep their order.
    const held = new Set<string>();

    async function isOfTeam(channel: SlackChannel, user: string | undefined): Promise<boolean> {
      const key = `${channel.id}:${user}`;
      const answer = members.get(key) ?? (await isMember(channel, user));
      members.set(key, answer);
      return answer;
    }

    // Gives what was found to the agent, the oldest first whatever its channel: those who wrote first
    // are answered first, and a reply is only recognized once the message before it is stored.
    async function takeFound(): Promise<void> {
      const messages = found.toSorted((a, b) => timeOf(a.message.ts) - timeOf(b.message.ts));
      found = [];
      for (const { channel, message } of messages) {
        if (stopping.signal.aborted) {
          return;
        }
        const event = eventOf(channel, message);
        // Slack is only asked about the people who write to the agent.
        // oxlint-disable-next-line no-await-in-loop
        if (held.has(channel.id) || !(await options.isForAgent(event))) {
          continue;
        }
        let isProved: boolean;
        try {
          // oxlint-disable-next-line no-await-in-loop
          isProved = await isOfTeam(channel, message.user);
        } catch (error) {
          held.add(channel.id);
          failures.set(channel.id, error);
          continue;
        }
        // oxlint-disable-next-line no-await-in-loop
        if (await options.take({ ...event, ...(isProved && { user_team: teamId }) })) {
          const threadTs = message.thread_ts ?? message.ts;
          toReadAgain.set(`${channel.id}:${threadTs}`, { channel, threadTs });
        }
      }
      heldSince = performance.now();
    }

    // Keeps what can be for the agent until everything is read, or for a minute at most.
    async function collect(channel: SlackChannel, pages: AsyncIterable<unknown[]>): Promise<void> {
      for await (const page of pages) {
        if (stopping.signal.aborted) {
          return;
        }
        found.push(
          ...readable(historyMessage, page)
            .filter(
              (message) =>
                timeOf(message.ts) > since && options.canBeForAgent(eventOf(channel, message)),
            )
            .map((message) => ({ channel, message })),
        );
      }
    }

    // A conversation that cannot be read does not keep the others waiting. One that is gone, or closed
    // to the agent, has nothing more for it.
    async function attempt(channel: SlackChannel, read: () => Promise<void>): Promise<void> {
      if (stopping.signal.aborted) {
        return;
      }
      try {
        await read();
      } catch (error) {
        if (isUnreadableHere(error)) {
          tellOnce(
            `Slack does not let the agent read ${channel.id} or one of its threads: ${describeError(error)}`,
          );
        } else {
          failures.set(channel.id, error);
        }
      }
      if (performance.now() - heldSince >= holdMs) {
        await takeFound();
      }
    }

    const readThread = ({ channel, threadTs }: Thread) =>
      attempt(channel, () =>
        collect(channel, history.replies(channel.id, threadTs, new Date(since))),
      );

    const channels = (await channelsToRead()).filter(({ id }) => !done.has(id));
    // The new messages of every channel come first: looking for the replies in all the threads can take
    // minutes.
    for (const channel of channels) {
      // oxlint-disable-next-line no-await-in-loop
      await attempt(channel, () => collect(channel, history.messages(channel.id, new Date(since))));
    }
    const known = await listSlackThreads(db);
    for (const channel of channels) {
      let threads: string[] = [];
      // oxlint-disable-next-line no-await-in-loop
      await attempt(channel, async () => {
        threads = await threadsToRead(channel, known, { since, oldest });
      });
      for (const threadTs of threads) {
        // oxlint-disable-next-line no-await-in-loop
        await readThread({ channel, threadTs });
      }
    }
    await takeFound();
    while (toReadAgain.size > 0 && !stopping.signal.aborted) {
      const threads = [...toReadAgain.values()];
      toReadAgain.clear();
      for (const thread of threads) {
        // oxlint-disable-next-line no-await-in-loop
        await readThread(thread);
      }
      // oxlint-disable-next-line no-await-in-loop
      await takeFound();
    }
    for (const { id } of channels) {
      if (!failures.has(id)) {
        done.add(id);
      }
    }
    if (failures.size > 0) {
      const reasons = [...failures].map(([id, error]) => `${id}: ${describeError(error)}`);
      throw new Error(`Slack channels not read: ${reasons.join("; ")}`);
    }
    // Those that still wait are only in memory: the next connection reads them again.
    if (!stopping.signal.aborted && !options.isWaiting()) {
      await saveSlackCursor(db, teamId, new Date(connectedAt.getTime() - overlapMs));
    }
  }

  let connectedAt: Date | undefined;
  let reading: Promise<void> | undefined;

  async function readAll(): Promise<void> {
    for (let at = connectedAt; at !== undefined && !stopping.signal.aborted; at = connectedAt) {
      const since = at;
      // What was read is not read again when another channel fails.
      const done = new Set<string>();
      connectedAt = undefined;
      // One after the other: a connection opened meanwhile is read next.
      // oxlint-disable-next-line no-await-in-loop
      await retryUntilDone(() => readMissed(since, done), {
        delaysMs: options.retryDelaysMs,
        // A new connection starts again from the same time, with every channel: other messages may have
        // been missed.
        stopped: () => stopping.signal.aborted || connectedAt !== undefined,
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
