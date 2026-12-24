import {
  type Database,
  hasWrittenIn,
  storeInboundMessage,
  storeOutboundMessage,
  type TurnInput,
} from "@request-agent/core";

import type { HandledMessage } from "../agent/handle-message.ts";
import { createInbox, type RetryDelays } from "../inbox.ts";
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
  handle: (input: TurnInput) => Promise<HandledMessage>;
  botUserId: string;
  teamId: string;
  logger: SlackAdapterLogger;
}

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

  async function receive(event: unknown, ack: () => Promise<void>): Promise<void> {
    const message = parseSlackEvent(event, context);
    // A plain channel message is only kept when it continues a thread the agent follows, from
    // someone who already wrote to the agent there: the other messages of the channel, and a
    // colleague of the team answering in the thread, are not stored.
    const relevant =
      message !== undefined &&
      (message.addressedToAgent ||
        (await hasWrittenIn(db, "SLACK", conversationId(message), message.user)));
    if (!relevant) {
      await ack();
      return;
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
    // Taken before Slack is acknowledged, so a failed acknowledgement cannot leave it unhandled. A
    // mention arrives both as a mention and as a channel message: it is handled once.
    inbox.accept(stored.messageId, message.user);
    await ack();
    if (stored.isNew) {
      await web
        .addReaction({ channel: message.channel, ts: message.ts, name: receivedReaction })
        .catch((error: unknown) => {
          logger.error("The reception reaction could not be added", error);
        });
    }
  }

  for (const type of ["app_mention", "message"] as const) {
    options.events.on(type, async ({ event, ack }) => {
      try {
        await receive(event, ack);
      } catch (error) {
        // Not acknowledged: Slack delivers the event again, and the stored message is not lost.
        logger.error(`Slack ${type} event could not be stored`, error);
      }
    });
  }

  logger.info("Slack adapter listening");
  return { idle: () => inbox.idle() };
}
