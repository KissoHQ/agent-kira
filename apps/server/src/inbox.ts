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
import { createAgentQuota } from "./agent-quota.ts";
import { createFairQueue } from "./fair-queue.ts";
import {
  createHandling,
  createReplyDelivery,
  defaultRetryDelaysMs,
  type Delivery,
  type HandlingOptions,
  unrecordedRetryDelayMs,
} from "./reliable-handling.ts";
import { retryUntilDone } from "./retry.ts";
import type { Stop } from "./shutdown.ts";

// The lanes of a channel move at the same time. A person the company knows never waits for the
// messages of strangers, which are handled apart, one after the other, and never dropped.
const lanes = {
  // Finds the lane of a message, from what is stored.
  sorting: "sorting",
  // Checks again a sender who could not be checked at reception. It can take a question to a DNS server
  // chosen by the sender, so a message whose sender is known never waits here.
  checking: "checking",
  known: "known",
  unknown: "unknown",
  answers: "answers",
} as const;

export interface Identity {
  trust: Trust;
  // A person the company knows, proved by the channel.
  isKnown: boolean;
  // The channel found that the address belongs to someone else, who must get no answer.
  isForged?: boolean;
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
  handle: (input: TurnInput, identity: Identity) => Promise<HandledMessage>;
  logger: InboxLogger;
  // Registers what to do when the server stops: the messages left are taken up by the next start.
  onStop?: ((stop: Stop) => void) | undefined;
  // The message as its adapter stored it, or undefined when its original is gone, such as after an
  // erasure: the message is then closed.
  read: (stored: MessageToResume) => Message | undefined;
  // Who wrote the message, as found at reception. Undefined when it could not be told then.
  identify: (message: Message) => Promise<Identity | undefined>;
  // Finds it again. Undefined when it still cannot be told, such as while DNS is down: it is asked
  // again later, then the sender counts as not verified, so the team reviews their message.
  checkAgain?: (message: Message, messageId: string) => Promise<Identity | undefined>;
  // Whether the message could not be read: it goes to the team, without the agent.
  isUnreadable?: (message: Message) => boolean;
  // The network address of a sender who only typed who they are, counted in place of their domain.
  networkAddress?: (messageId: string) => string | undefined;
  // Slack channel or email address the message was sent to, to recognize a dedicated channel.
  channelAddress: (message: Message) => string | null | Promise<string | null>;
  // What the sender will read of an answer (see HandlingOptions).
  answerAs?: (
    message: Message,
    messageId: string,
    identity: Identity,
  ) => "ANSWER" | "NOTICE" | "NOTHING";
  // How to send the answer kept with a handled message. Undefined when it must not be sent.
  answer: (answer: {
    message: Message;
    messageId: string;
    identity: Identity;
    reply: string;
  }) => Promise<Omit<Delivery, "messageId" | "isResumed"> | undefined>;
  // How many answers are sent at the same time: one by default.
  answersAtOnce?: number;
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
    widths: { [lanes.answers]: options.answersAtOnce ?? 1 },
  });
  const stopping = new AbortController();
  options.onStop?.(() => {
    stopping.abort();
    return queue.stop();
  });
  const deliveryTask = createReplyDelivery(
    db,
    logger,
    options.sendRetryDelaysMs,
    unrecordedDelayMs,
  );
  const quota = createAgentQuota({
    onLimit: (limit) => {
      logger.info(
        `The limit "${limit}" of the ${channel} messages given to the model is reached: the next ones go to the team`,
      );
    },
  });
  // The messages between their reception and the end of their handling, so one given twice, such as
  // by a mail server read again, is handled once.
  const held = new Set<string>();

  function leave(messageId: string): undefined {
    held.delete(messageId);
    options.onHandled?.(messageId);
    return undefined;
  }

  type Load = (messageId: string) => Promise<Message | undefined>;

  // The message to handle, or undefined when there is nothing left to do with it.
  async function loadUnhandled(messageId: string): Promise<Message | undefined> {
    const stored = await messageToResume(db, messageId);
    const message = stored === undefined || stored.isHandled ? undefined : options.read(stored);
    if (message === undefined) {
      if (stored?.isHandled === false) {
        await markHandled(db, messageId);
      }
      leave(messageId);
    }
    return message;
  }

  // The answer kept with a message, or undefined when there is none to send.
  async function keptAnswer(messageId: string) {
    const stored = await messageToResume(db, messageId);
    if (stored === undefined || stored.pendingReply === null) {
      return undefined;
    }
    const message = options.read(stored);
    if (message === undefined) {
      await markReplySent(db, messageId);
      return undefined;
    }
    return { message, reply: stored.pendingReply };
  }

  const loadAnswered: Load = async (messageId) => (await keptAnswer(messageId))?.message;

  // Finds who wrote the message, then gives it to its next step.
  function identified(
    messageId: string,
    sender: string,
    load: Load,
    next: (identity: Identity, message: Message) => void,
  ): void {
    let checks = 0;
    async function checkAgain(): Promise<number | undefined> {
      const message = await load(messageId);
      if (message === undefined) {
        return undefined;
      }
      const identity = await options.checkAgain?.(message, messageId);
      const delayMs = retryDelaysMs[checks];
      checks += 1;
      if (identity === undefined && delayMs !== undefined) {
        logger.info(`The sender of message ${messageId} will be checked again`);
        return delayMs;
      }
      next(identity ?? unverified, message);
      return undefined;
    }
    queue.push({ lane: lanes.sorting, sender }, async () => {
      const message = await load(messageId);
      if (message === undefined) {
        return undefined;
      }
      const identity = await options.identify(message);
      if (identity === undefined) {
        queue.push({ lane: lanes.checking, sender }, checkAgain);
      } else {
        next(identity, message);
      }
      return undefined;
    });
  }

  function sort(messageId: string, sender: string): void {
    identified(messageId, sender, loadUnhandled, (identity, message) => {
      // The senders of unreadable messages are not known: each one is a sender of its own, so none
      // waits for another.
      const isUnreadable = options.isUnreadable?.(message) === true;
      handle(messageId, isUnreadable ? messageId : sender, identity);
    });
  }

  function handle(messageId: string, sender: string, identity: Identity): void {
    let handling: ReturnType<typeof createHandling> | undefined;
    function whyWithoutAgent(message: Message): HandlingOptions["withoutAgent"] {
      if (options.isUnreadable?.(message) === true) {
        return "UNREADABLE";
      }
      const beyond = quota.take(sender, identity, options.networkAddress?.(messageId));
      return beyond && { beyond };
    }
    queue.push({ lane: identity.isKnown ? lanes.known : lanes.unknown, sender }, async () => {
      const message = await loadUnhandled(messageId);
      if (message === undefined) {
        // Its answer is still to send when only the news that it was handled got lost.
        sendAnswer(messageId, identity);
        return undefined;
      }
      const channelAddress = await options.channelAddress(message);
      // Made once, so a message is counted once in the quota, whatever the number of attempts.
      handling ??= createHandling(
        db,
        { messageId, trust: identity.trust, channelAddress },
        {
          handle: (input) => options.handle(input, identity),
          withoutAgent: whyWithoutAgent(message),
          answerAs: () => options.answerAs?.(message, messageId, identity) ?? "ANSWER",
          retryDelaysMs,
          stopping: stopping.signal,
        },
      );
      const outcome = await handling();
      if (outcome.kind === "retry") {
        logger.error(`Message ${messageId} will be handled again`, outcome.error);
        return outcome.delayMs;
      }
      if (outcome.failure !== undefined) {
        logger.error(`Message ${messageId} was filed for a person`, outcome.failure);
      }
      if (outcome.reply !== null) {
        sendAnswer(messageId, identity);
      }
      return leave(messageId);
    });
  }

  // Sends the answer kept with a handled message. Answers are sent apart from the handling, so a mail
  // server that is down does not stop it, and each one on its own: one that the channel refuses does
  // not hold back the next ones of the same person.
  function sendAnswer(messageId: string, identity: Identity, isResumed = false): void {
    let deliver: ReturnType<typeof deliveryTask> | undefined;
    queue.push({ lane: lanes.answers, sender: messageId }, async () => {
      if (deliver !== undefined) {
        return deliver();
      }
      const kept = await keptAnswer(messageId);
      if (kept === undefined) {
        return undefined;
      }
      const delivery = await options.answer({ ...kept, messageId, identity });
      deliver = deliveryTask({
        messageId,
        isResumed,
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
      identified(messageId, sender, loadAnswered, (identity) => {
        sendAnswer(messageId, identity, true);
      });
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
