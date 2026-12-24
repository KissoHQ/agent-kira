import {
  type Database,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  markReplySent,
  type MessageToResume,
  messageToResume,
  type Trust,
  type TurnInput,
} from "@request-agent/core";

import type { HandledMessage } from "./agent/handle-message.ts";
import { createFairQueue } from "./fair-queue.ts";
import {
  createReplyDelivery,
  defaultRetryDelaysMs,
  type Delivery,
  fileUnreadable,
  handleReliably,
  unrecordedRetryDelayMs,
} from "./reliable-handling.ts";
import { retryUntilDone } from "./retry.ts";

// The lanes of a channel move at the same time. A person the company knows never waits for the
// messages of strangers, which are handled apart, one after the other, and never dropped.
const lanes = {
  // Finds who wrote the message, which can take a question to the DNS, and so the lane it goes to.
  sorting: "sorting",
  known: "known",
  unknown: "unknown",
  answers: "answers",
} as const;

export interface Identity {
  trust: Trust;
  // A person the company knows, proved by the channel.
  isKnown: boolean;
}

export interface InboxLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface RetryDelays {
  // Waits before handling a failed message again, after the first and second failures, and before
  // checking again a sender who could not be checked.
  retryDelaysMs?: number[] | undefined;
  // Waits before trying again what the database could not do.
  unrecordedRetryDelayMs?: number | undefined;
  // Waits before sending an answer again when the channel refused it.
  sendRetryDelaysMs?: number[] | undefined;
}

export interface InboxOptions<Message> extends RetryDelays {
  channel: Parameters<typeof listUnhandledMessages>[1];
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: (input: TurnInput) => Promise<HandledMessage>;
  logger: InboxLogger;
  // The message as its adapter stored it, or undefined when its original is gone, such as after an
  // erasure: the message is then closed.
  read: (stored: MessageToResume) => Message | undefined;
  // Who wrote the message. Undefined when it cannot be told now, such as while DNS is down: it is
  // asked again later, then the sender counts as not verified, so the team reviews their message.
  identify: (message: Message, messageId: string) => Promise<Identity | undefined>;
  // Whether the message could not be read: it goes to the team, without the agent.
  isUnreadable?: (message: Message) => boolean;
  // Slack channel or email address the message was sent to, to recognize a dedicated channel.
  channelAddress: (message: Message) => string | null;
  // How to send the answer kept with a handled message. Undefined when it must not be sent.
  answer: (answer: {
    message: Message;
    messageId: string;
    trust: Trust;
    reply: string;
  }) => Promise<Omit<Delivery, "messageId"> | undefined>;
  // Told when a message left the queue of the agent.
  onHandled?: (messageId: string) => void;
}

const unverified: Identity = { trust: "UNVERIFIED", isKnown: false };

// Handles the stored messages of one channel and sends their answers. The database is the only
// place where messages wait: the inbox holds their identifiers, and loads each message when its turn
// comes. A message whose work was interrupted, by a failure or a restart, is taken up again, and one
// already handled is not handled twice.
export function createInbox<Message>(options: InboxOptions<Message>) {
  const { channel, db, logger } = options;
  const retryDelaysMs = options.retryDelaysMs ?? defaultRetryDelaysMs;
  const unrecordedDelayMs = options.unrecordedRetryDelayMs ?? unrecordedRetryDelayMs;
  const queue = createFairQueue({
    onError: (error) => {
      logger.error(`A ${channel} message waits: the work on it failed`, error);
    },
    errorDelayMs: unrecordedDelayMs,
  });
  const deliveryTask = createReplyDelivery(
    db,
    logger,
    options.sendRetryDelaysMs,
    unrecordedDelayMs,
  );
  // The messages between their reception and the end of their handling, so one given twice, such as
  // by a mail server read again, is handled once.
  const held = new Set<string>();

  function leave(messageId: string): undefined {
    held.delete(messageId);
    options.onHandled?.(messageId);
    return undefined;
  }

  // The message, or undefined when there is nothing left to do with it.
  async function load(messageId: string): Promise<Message | undefined> {
    const stored = await messageToResume(db, messageId);
    if (stored === undefined || stored.isHandled) {
      return undefined;
    }
    const message = options.read(stored);
    if (message === undefined) {
      await markHandled(db, messageId);
    }
    return message;
  }

  function sort(messageId: string, sender: string): void {
    let checks = 0;
    queue.push({ lane: lanes.sorting, sender }, async () => {
      const message = await load(messageId);
      if (message === undefined) {
        return leave(messageId);
      }
      const identity = await options.identify(message, messageId);
      const delayMs = retryDelaysMs[checks];
      checks += 1;
      if (identity === undefined && delayMs !== undefined) {
        logger.info(`The sender of message ${messageId} will be checked again`);
        return delayMs;
      }
      handle(messageId, sender, identity ?? unverified);
      return undefined;
    });
  }

  function handle(messageId: string, sender: string, identity: Identity): void {
    queue.push({ lane: identity.isKnown ? lanes.known : lanes.unknown, sender }, async () => {
      const message = await load(messageId);
      if (message === undefined) {
        return leave(messageId);
      }
      const input: TurnInput = {
        messageId,
        trust: identity.trust,
        channelAddress: options.channelAddress(message),
      };
      const outcome = await (options.isUnreadable?.(message) === true
        ? fileUnreadable(db, input)
        : handleReliably(db, options.handle, input, retryDelaysMs));
      if (outcome.kind === "retry") {
        logger.error(`Message ${messageId} will be handled again`, outcome.error);
        return outcome.delayMs;
      }
      if (outcome.failure !== undefined) {
        logger.error(`Message ${messageId} was filed for a person`, outcome.failure);
      }
      if (outcome.reply !== null) {
        sendAnswer(messageId, sender, identity);
      }
      return leave(messageId);
    });
  }

  // Sends the answer kept with a handled message. Answers are sent apart from the handling, so a mail
  // server that is down does not stop it.
  function sendAnswer(messageId: string, sender: string, known?: Identity): void {
    let deliver: ReturnType<typeof deliveryTask> | undefined;
    let checks = 0;
    queue.push({ lane: lanes.answers, sender }, async () => {
      if (deliver !== undefined) {
        return deliver();
      }
      const stored = await messageToResume(db, messageId);
      if (stored === undefined || stored.pendingReply === null) {
        return undefined;
      }
      const message = options.read(stored);
      if (message === undefined) {
        await markReplySent(db, messageId);
        return undefined;
      }
      const identity = known ?? (await options.identify(message, messageId));
      const delayMs = retryDelaysMs[checks];
      checks += 1;
      if (identity === undefined && delayMs !== undefined) {
        return delayMs;
      }
      const delivery = await options.answer({
        message,
        messageId,
        trust: (identity ?? unverified).trust,
        reply: stored.pendingReply,
      });
      deliver = deliveryTask({
        messageId,
        ...(delivery ?? { send: () => Promise.resolve(undefined) }),
      });
      return deliver();
    });
  }

  // The messages left by the last run of the server: the answers kept but not sent, then the messages
  // never handled, in their order.
  async function resumeStored(): Promise<string[]> {
    const [pending, unhandled] = await Promise.all([
      listPendingReplies(db, channel),
      listUnhandledMessages(db, channel),
    ]);
    for (const { messageId, sender } of pending) {
      sendAnswer(messageId, sender);
    }
    // A message received since the start can be listed too: it is already held.
    const left = unhandled.filter(({ messageId }) => !held.has(messageId));
    for (const { messageId, sender } of left) {
      held.add(messageId);
      sort(messageId, sender);
    }
    return left.map(({ messageId }) => messageId);
  }

  // Tried again until the database answers. The messages received meanwhile come after these ones.
  const resumed = retryUntilDone(resumeStored, {
    delaysMs: [unrecordedDelayMs],
    onFailure: (error) => {
      logger.error(
        `The waiting ${channel} messages could not be resumed, tried again later`,
        error,
      );
    },
  });

  async function takeAfterResumed(messageId: string, sender: string): Promise<void> {
    await resumed;
    sort(messageId, sender);
  }

  return {
    // Resolves, once the database answered, with the messages taken up from the last run.
    resumed: resumed.then((messageIds) => messageIds ?? []),
    // Takes a stored message. Giving it again, or giving one already handled, changes nothing.
    accept(messageId: string, sender: string): void {
      if (held.has(messageId)) {
        return;
      }
      held.add(messageId);
      void takeAfterResumed(messageId, sender);
    },
    // Resolves once every message is handled and every answer sent, for the tests.
    async idle(): Promise<void> {
      await resumed;
      await queue.idle();
    },
  };
}
