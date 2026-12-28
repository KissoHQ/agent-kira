import {
  type Database,
  hasWrittenIn,
  isRefusedData,
  storeInboundMessage,
  storeOutboundMessage,
} from "@request-agent/core";

import { createInbox, type InboxOptions, type RetryDelays } from "../inbox.ts";
import { connectRetryDelaysMs, retryUntilDone } from "../retry.ts";
import { createCatchUp, type SlackHistory } from "./catch-up.ts";
import { isPermanentSlackError } from "./errors.ts";
import { parseSlackEvent, type SlackMessage } from "./events.ts";

// The parts of the Slack clients the adapter uses, so tests can replace them.
export interface SlackEventSource {
  on(
    type: "app_mention" | "message",
    listener: (args: { event: unknown; ack: () => Promise<void> }) => Promise<void>,
  ): void;
}

export interface SlackAnswer {
  channel: string;
  threadTs: string;
  messageId: string;
}

export interface SlackWebApi {
  // The answer carries the internal ID of the message it answers, which people do not see.
  postInThread(answer: SlackAnswer & { text: string }): Promise<{ ts: string }>;
  // The answer to that message, when it is already in the thread.
  findInThread(answer: SlackAnswer & { since: string }): Promise<{ ts: string } | undefined>;
  addReaction(reaction: { channel: string; ts: string; name: string }): Promise<void>;
}

export interface SlackAdapterLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface SlackAdapterOptions extends RetryDelays {
  events: SlackEventSource;
  web: SlackWebApi;
  history: SlackHistory;
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: InboxOptions<unknown>["handle"];
  botUserId: string;
  teamId: string;
  logger: SlackAdapterLogger;
  onStop?: InboxOptions<unknown>["onStop"];
  now?: () => Date;
  // What was written before is left to the team.
  answersSince?: Date | null;
  // How long a message found after a cut waits for the others to be read.
  holdMs?: number | undefined;
}

export interface SlackAdapter {
  // To call each time the connection to Slack opens: reads the messages sent while it was closed.
  connected: () => void;
  // Resolves once every message is handled and every answer sent, for the tests.
  idle: () => Promise<void>;
}

// Events kept in memory at most while the database is down. The messages of the channels that do not
// name the agent, most of which are not for it, leave half of the places to the others.
const maxWaitingEvents = 1000;
const maxOtherWaitingEvents = maxWaitingEvents / 2;

// Whether the event holds a value that this program itself cannot use, such as an impossible date.
function isInvalidValue(error: unknown): boolean {
  let cause = error;
  while (cause instanceof Error && !(cause instanceof RangeError)) {
    cause = cause.cause;
  }
  return cause instanceof RangeError;
}

// The reaction that tells the sender the message was received and is being handled.
const receivedReaction = "eyes";

const conversationId = (message: SlackMessage) => `${message.channel}:${message.threadTs}`;
const slackId = (channel: string, ts: string) => `${channel}:${ts}`;
// For the log: neither the place nor the time of a message says anything of its text.
const nameOf = ({ channel, ts }: SlackMessage) => `The Slack message ${slackId(channel, ts)}`;

// Slack timestamps are seconds since the epoch, with microseconds after the dot.
const sentAt = (ts: string) => new Date(Number(ts) * 1000);

// Connects Slack to the agent. Each message is stored before Slack is acknowledged, so a message
// Slack considers delivered is stored, then handled in its turn (see inbox.ts).
export async function startSlackAdapter(options: SlackAdapterOptions): Promise<SlackAdapter> {
  const { db, web, logger } = options;
  const context = { botUserId: options.botUserId, teamId: options.teamId };

  async function record(message: SlackMessage, text: string, posted: { ts: string }) {
    await storeOutboundMessage(db, {
      channel: "SLACK",
      conversationExternalId: conversationId(message),
      externalId: slackId(message.channel, posted.ts),
      sender: options.botUserId,
      bodyText: text,
      raw: { ts: posted.ts },
      sentAt: sentAt(posted.ts),
      // Ties the answer to the message it answers, and so to the request of that message.
      inReplyTo: slackId(message.channel, message.ts),
    });
  }

  const inbox = createInbox<SlackMessage>({
    ...options,
    channel: "SLACK",
    read: (stored) => parseSlackEvent(stored.raw, context),
    // Slack proves who writes. A colleague is known even before they are registered as a contact.
    identify: ({ sameTeam }) =>
      Promise.resolve({ trust: sameTeam ? "VERIFIED" : "UNVERIFIED", isKnown: sameTeam }),
    channelAddress: (message) => message.channel,
    answer: ({ message, messageId, reply }) => {
      const { channel, threadTs, ts: since } = message;
      const answer = { channel, threadTs, messageId };
      return Promise.resolve({
        send: async () => {
          const posted = await web.postInThread({ ...answer, text: reply });
          return () => record(message, reply, posted);
        },
        findSent: async () => {
          const posted = await web.findInThread({ ...answer, since });
          return posted && (() => record(message, reply, posted));
        },
        isPermanent: isPermanentSlackError,
      });
    },
  });

  // A plain channel message is only for the agent when it continues a thread the agent follows, from
  // someone who already wrote to the agent there: the other messages of the channel, and a colleague of
  // the team answering in the thread, are not stored.
  const isForAgent = async (message: SlackMessage): Promise<boolean> =>
    message.addressedToAgent ||
    hasWrittenIn(db, "SLACK", conversationId(message), message.user, sentAt(message.ts));

  // Stores the message of an event and takes it, when it is one for the agent. Taken before Slack is
  // acknowledged, so a failed acknowledgement cannot leave it unhandled.
  async function keep(
    event: unknown,
  ): Promise<{ message: SlackMessage; isNew: boolean } | undefined> {
    const message = parseSlackEvent(event, context);
    if (message === undefined || !(await isForAgent(message))) {
      return undefined;
    }
    const stored = await storeInboundMessage(db, {
      channel: "SLACK",
      conversationExternalId: conversationId(message),
      externalId: slackId(message.channel, message.ts),
      sender: message.user,
      bodyText: message.text,
      raw: event,
      sentAt: sentAt(message.ts),
      attachments: message.files,
    });
    // A mention arrives both as a mention and as a channel message: it is handled once.
    inbox.accept(stored.messageId, message.user);
    return { message, isNew: stored.isNew };
  }

  async function showReceived(kept: Awaited<ReturnType<typeof keep>>): Promise<void> {
    if (kept?.isNew === true) {
      const { message } = kept;
      await web
        .addReaction({ channel: message.channel, ts: message.ts, name: receivedReaction })
        .catch((error: unknown) => {
          logger.error("The reception reaction could not be added", error);
        });
    }
  }

  // Stores the message of an event, or gives it up when it can never be stored.
  async function keepUnlessRefused(event: unknown, name: string): ReturnType<typeof keep> {
    try {
      return await keep(event);
    } catch (error) {
      // Any other failure is one of the database, such as a full disk: it can be repaired.
      if (isRefusedData(error) || isInvalidValue(error)) {
        logger.error(`${name} was given up: it cannot be stored`, error);
        return undefined;
      }
      throw error;
    }
  }

  // The events that wait for the database, in their order: a reply in a thread is only recognized once
  // the message that started it is stored.
  const waiting: { key: string; event: unknown; name: string }[] = [];
  let storing: Promise<void> | undefined;

  async function storeWaiting(): Promise<void> {
    const delayMs = options.unrecordedRetryDelayMs;
    for (let next = waiting[0]; next !== undefined; next = waiting[0]) {
      const { event, name } = next;
      // In their order, each one after the one before it.
      // oxlint-disable-next-line no-await-in-loop
      const kept = await retryUntilDone(() => keepUnlessRefused(event, name), {
        delaysMs: delayMs === undefined ? connectRetryDelaysMs : [delayMs],
        // Reported when it was received.
        onFailure: () => {},
      });
      waiting.shift();
      void showReceived(kept);
    }
    storing = undefined;
  }

  // Slack delivers an event that is not acknowledged only a few times, over some minutes: this server
  // keeps it too, until the database takes it.
  function wait(type: string, event: unknown, message: SlackMessage): void {
    const name = nameOf(message);
    const key = `${type}:${name}`;
    if (waiting.some((other) => other.key === key)) {
      return;
    }
    const room = message.addressedToAgent ? maxWaitingEvents : maxOtherWaitingEvents;
    if (waiting.length >= room) {
      logger.error(`${name} was not kept`, new Error("Too many messages wait for the database"));
      return;
    }
    waiting.push({ key, event, name });
    storing ??= storeWaiting();
  }

  // Whether the event was stored, or is not for the agent. Otherwise it waits.
  async function receive(type: string, event: unknown) {
    const message = parseSlackEvent(event, context);
    if (message !== undefined && waiting.length > 0) {
      wait(type, event, message);
      return { isDone: false };
    }
    try {
      return { isDone: true, kept: await keep(event) };
    } catch (error) {
      logger.error(`A Slack ${type} event waits: it could not be stored`, error);
      if (message !== undefined) {
        wait(type, event, message);
      }
      return { isDone: false };
    }
  }

  // One at a time: a reply that comes while the message before it is being stored is its follow-up.
  let lastReceived: Promise<unknown> = Promise.resolve();

  const catchUp = createCatchUp({
    history: options.history,
    db,
    teamId: options.teamId,
    // A message that starts a thread without naming the agent is not for it.
    canBeForAgent: (event) => {
      const message = parseSlackEvent(event, context);
      return message !== undefined && (message.addressedToAgent || message.threadTs !== message.ts);
    },
    isForAgent: async (event) => {
      await lastReceived;
      const message = parseSlackEvent(event, context);
      return message !== undefined && isForAgent(message);
    },
    take: async (event) => {
      const message = parseSlackEvent(event, context);
      if (message === undefined) {
        return false;
      }
      const taking = lastReceived.then(() => keepUnlessRefused(event, nameOf(message)));
      // The next one does not depend on this one, which its caller reports.
      lastReceived = taking.catch(() => {});
      const kept = await taking;
      void showReceived(kept);
      return kept?.isNew === true;
    },
    isWaiting: () => waiting.length > 0,
    holdMs: options.holdMs,
    answersSince: options.answersSince ?? null,
    logger,
    ...(options.unrecordedRetryDelayMs !== undefined && {
      retryDelaysMs: [options.unrecordedRetryDelayMs],
    }),
    ...(options.now && { now: options.now }),
  });
  options.onStop?.(catchUp.stop);

  for (const type of ["app_mention", "message"] as const) {
    options.events.on(type, async ({ event, ack }) => {
      const receiving = lastReceived.then(() => receive(type, event));
      lastReceived = receiving;
      const { isDone, kept } = await receiving;
      if (isDone) {
        await ack().catch((error: unknown) => {
          logger.error(`A stored Slack ${type} event could not be acknowledged`, error);
        });
        await showReceived(kept);
      }
    });
  }

  logger.info("Slack adapter listening");
  return {
    connected: catchUp.connected,
    idle: async () => {
      await catchUp.idle();
      await storing;
      await inbox.idle();
    },
  };
}
