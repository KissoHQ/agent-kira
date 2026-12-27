import {
  type Database,
  hasWrittenIn,
  storeInboundMessage,
  storeOutboundMessage,
} from "@request-agent/core";

import { createInbox, type InboxOptions, type RetryDelays } from "../inbox.ts";
import { createFailureCheck } from "../lasting-failure.ts";
import { connectRetryDelaysMs, retryUntilDone } from "../retry.ts";
import { isPermanentSlackError } from "./errors.ts";
import { parseSlackEvent, type SlackMessage } from "./events.ts";

// The parts of the Slack clients the adapter uses, so tests can replace them.
export interface SlackEventSource {
  on(
    type: "app_mention" | "message",
    listener: (args: { event: unknown; ack: () => Promise<void> }) => Promise<void>,
  ): void;
}

export interface SlackWebApi {
  postInThread(message: {
    channel: string;
    threadTs: string;
    text: string;
  }): Promise<{ ts: string }>;
  addReaction(reaction: { channel: string; ts: string; name: string }): Promise<void>;
}

export interface SlackAdapterLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface SlackAdapterOptions extends RetryDelays {
  events: SlackEventSource;
  web: SlackWebApi;
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: InboxOptions<unknown>["handle"];
  botUserId: string;
  teamId: string;
  logger: SlackAdapterLogger;
}

// Events kept in memory at most while the database is down.
const maxKeptEvents = 1000;

// The reaction that tells the sender the message was received and is being handled.
const receivedReaction = "eyes";

const conversationId = (message: SlackMessage) => `${message.channel}:${message.threadTs}`;
const messageId = (channel: string, ts: string) => `${channel}:${ts}`;

// Slack timestamps are seconds since the epoch, with microseconds after the dot.
const sentAt = (ts: string) => new Date(Number(ts) * 1000);

// Connects Slack to the agent. Each message is stored before Slack is acknowledged, so a message
// Slack considers delivered is stored, then handled in its turn (see inbox.ts).
export async function startSlackAdapter(
  options: SlackAdapterOptions,
): Promise<{ idle: () => Promise<void> }> {
  const { db, web, logger } = options;
  const context = { botUserId: options.botUserId, teamId: options.teamId };

  async function record(message: SlackMessage, text: string, posted: { ts: string }) {
    await storeOutboundMessage(db, {
      channel: "SLACK",
      conversationExternalId: conversationId(message),
      externalId: messageId(message.channel, posted.ts),
      sender: options.botUserId,
      bodyText: text,
      raw: { ts: posted.ts },
      sentAt: sentAt(posted.ts),
      // Ties the answer to the message it answers, and so to the request of that message.
      inReplyTo: messageId(message.channel, message.ts),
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
    answer: ({ message, reply }) =>
      Promise.resolve({
        send: async () => {
          const posted = await web.postInThread({
            channel: message.channel,
            threadTs: message.threadTs,
            text: reply,
          });
          return () => record(message, reply, posted);
        },
        isPermanent: isPermanentSlackError,
      }),
  });

  // Stores the message of an event and takes it, when it is one for the agent. Taken before Slack is
  // acknowledged, so a failed acknowledgement cannot leave it unhandled.
  async function keep(
    event: unknown,
  ): Promise<{ message: SlackMessage; isNew: boolean } | undefined> {
    const message = parseSlackEvent(event, context);
    // A plain channel message is only kept when it continues a thread the agent follows, from
    // someone who already wrote to the agent there: the other messages of the channel, and a
    // colleague of the team answering in the thread, are not stored.
    const relevant =
      message !== undefined &&
      (message.addressedToAgent ||
        (await hasWrittenIn(db, "SLACK", conversationId(message), message.user)));
    if (!relevant) {
      return undefined;
    }
    const stored = await storeInboundMessage(db, {
      channel: "SLACK",
      conversationExternalId: conversationId(message),
      externalId: messageId(message.channel, message.ts),
      sender: message.user,
      bodyText: message.text,
      raw: event,
      sentAt: sentAt(message.ts),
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

  let keptEvents = 0;

  // Slack delivers an event that is not acknowledged only a few times, over some minutes: this server
  // keeps it too, until the database takes it. Stored twice, a message is handled once.
  async function keepLater(event: unknown): Promise<void> {
    if (keptEvents >= maxKeptEvents) {
      logger.error(
        "A Slack event was not kept",
        new Error("Too many events wait for the database"),
      );
      return;
    }
    keptEvents += 1;
    const isLasting = createFailureCheck(db);
    const delayMs = options.unrecordedRetryDelayMs;
    const kept = await retryUntilDone(
      async () => {
        try {
          return await keep(event);
        } catch (error) {
          if (await isLasting(error)) {
            logger.error("A Slack event was given up: the database refuses it", error);
            return undefined;
          }
          throw error;
        }
      },
      {
        delaysMs: delayMs === undefined ? connectRetryDelaysMs : [delayMs],
        // Reported when it was received.
        onFailure: () => {},
      },
    );
    keptEvents -= 1;
    await showReceived(kept);
  }

  for (const type of ["app_mention", "message"] as const) {
    options.events.on(type, async ({ event, ack }) => {
      let kept: Awaited<ReturnType<typeof keep>>;
      try {
        kept = await keep(event);
      } catch (error) {
        logger.error(`A Slack ${type} event waits: it could not be stored`, error);
        await keepLater(event);
        return;
      }
      await ack().catch((error: unknown) => {
        logger.error(`A stored Slack ${type} event could not be acknowledged`, error);
      });
      await showReceived(kept);
    });
  }

  logger.info("Slack adapter listening");
  return { idle: () => inbox.idle() };
}
