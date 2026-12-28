import type { Database, TurnInput } from "@request-agent/core";

import type { HandledMessage } from "../src/agent/handle-message.ts";
import {
  type SlackAnswer,
  type SlackEventSource,
  startSlackAdapter,
} from "../src/slack/adapter.ts";
import type { SlackChannel, SlackHistory } from "../src/slack/catch-up.ts";

export const botUserId = "UBOT";
export const teamId = "T1";

// A list as Slack gives it, page after page.
export async function* pagesOf(messages: unknown[], size = 200): AsyncGenerator<unknown[]> {
  yield* Array.from({ length: Math.max(1, Math.ceil(messages.length / size)) }, (_, page) =>
    Promise.resolve(messages.slice(page * size, (page + 1) * size)),
  );
}

export const nothingWritten: SlackHistory = {
  channels: () => Promise.resolve([]),
  messages: () => pagesOf([]),
  replies: () => pagesOf([]),
  teamOf: () => Promise.resolve(undefined),
};

export interface WrittenMessage {
  ts: string;
  thread_ts?: string;
  user?: string;
  text: string;
  [field: string]: unknown;
}

const after = (since: Date, ts: string) => Number(ts) * 1000 > since.getTime();

// What people wrote in Slack, read again as its methods do: `conversations.history` finds a message by
// its own date and leaves out the replies of the threads, and `conversations.replies` always gives the
// message that started the thread. Neither documents the team of a sender.
export function writtenInSlack(
  channels: { channel: SlackChannel; messages: WrittenMessage[] }[],
  pageSize?: number,
  // The workspace of each person Slack knows.
  teams: Record<string, string> = {},
) {
  const written = (id: string) =>
    (channels.find(({ channel }) => channel.id === id)?.messages ?? []).map((message) =>
      Object.assign({ type: "message", user: "UALICE" }, message),
    );
  const reads: string[] = [];
  const history: SlackHistory = {
    channels: () => Promise.resolve(channels.map(({ channel }) => channel)),
    messages: (id, since) => {
      reads.push(id);
      const all = written(id);
      const found = all.filter(
        ({ ts, thread_ts: thread }) => after(since, ts) && (thread === undefined || thread === ts),
      );
      return pagesOf(
        found.toReversed().map((message) => {
          const replies = all.filter(({ ts, thread_ts: t }) => t === message.ts && ts !== t);
          return Object.assign({ latest_reply: replies.at(-1)?.ts }, message);
        }),
        pageSize,
      );
    },
    replies: (id, threadTs, since) => {
      reads.push(`${id}:${threadTs}`);
      return pagesOf(
        written(id).filter(
          ({ ts, thread_ts: thread }) =>
            ts === threadTs || (thread === threadTs && after(since, ts)),
        ),
      );
    },
    teamOf: (user) => Promise.resolve(teams[user]),
  };
  return { history, reads };
}

type PostedAnswer = SlackAnswer & { text: string; ts: string };

type Listener = Parameters<SlackEventSource["on"]>[1];

// A Slack that delivers the events the test sends, and records what the adapter posts.
export async function fakeSlack(
  db: Database,
  handle: (input: TurnInput) => Promise<HandledMessage>,
  {
    history = nothingWritten,
    now,
    answersSince,
    isSilent = () => false,
    holdMs,
    posted = [],
  }: {
    history?: SlackHistory;
    now?: () => Date;
    answersSince?: Date;
    // How long the messages found wait for the rest to be read.
    holdMs?: number;
    // Whether Slack posts an answer without a word, so the call seems to fail.
    isSilent?: () => boolean;
    // What a server that ran before posted.
    posted?: PostedAnswer[];
  } = {},
) {
  const listeners = new Map<string, Listener>();
  const reactions: string[] = [];
  const handled: TurnInput[] = [];
  const logged: string[] = [];
  const failures: unknown[] = [];
  const stops: (() => Promise<void>)[] = [];
  let next = 0;
  let acknowledged = 0;
  const adapter = await startSlackAdapter({
    events: { on: (type, listener) => listeners.set(type, listener) },
    web: {
      postInThread: (answer) => {
        next += 1;
        const ts = `1793000100.00000${next}`;
        posted.push({ ...answer, ts });
        return isSilent()
          ? Promise.reject(new Error("The operation was aborted due to timeout"))
          : Promise.resolve({ ts });
      },
      findInThread: ({ channel, threadTs, messageId, since }) =>
        Promise.resolve(
          posted.find(
            (answer) =>
              answer.channel === channel &&
              answer.threadTs === threadTs &&
              answer.messageId === messageId &&
              Number(answer.ts) >= Number(since),
          ),
        ),
      addReaction: ({ name }) => {
        reactions.push(name);
        return Promise.resolve();
      },
    },
    history,
    db,
    handle: (input) => {
      handled.push(input);
      return handle(input);
    },
    botUserId,
    teamId,
    logger: {
      info: (message) => {
        logged.push(message);
      },
      error: (_message, error) => {
        failures.push(error);
      },
    },
    onStop: (stop) => {
      stops.push(stop);
    },
    ...(now && { now }),
    ...(answersSince && { answersSince }),
    holdMs,
    // Retries come at once, so the tests do not wait.
    retryDelaysMs: [1, 1],
    unrecordedRetryDelayMs: 1,
    sendRetryDelaysMs: [1],
  });

  async function deliver(type: "app_mention" | "message", event: Record<string, unknown>) {
    let acked = false;
    const listener = listeners.get(type);
    if (listener === undefined) {
      throw new Error(`No listener for ${type}`);
    }
    await listener({
      // A message of a member of the workspace, as Slack sends it, with its team.
      event: {
        type,
        channel: "C1",
        ts: "1793000000.000100",
        user: "UALICE",
        team: teamId,
        ...event,
      },
      ack: () => {
        acked = true;
        acknowledged += 1;
        return Promise.resolve();
      },
    });
    await adapter.idle();
    return acked;
  }

  // The connection opens, and the messages sent while it was closed are read.
  async function connect() {
    adapter.connected();
    await adapter.idle();
  }

  return {
    deliver,
    connect,
    posted,
    reactions,
    handled,
    logged,
    failures,
    stop: () => Promise.all(stops.map((stop) => stop())),
    acknowledged: () => acknowledged,
    idle: adapter.idle,
  };
}

export const answered = (reply: string | null) => () =>
  Promise.resolve({ reply, filedBySystem: false });
