import {
  type Database,
  fileUnhandledMessage,
  handledAtOf,
  markHandled,
  markReplySent,
  maxHandlingAttempts,
  originalOf,
  prepareTurn,
  recordFailedAttempt,
  type TurnInput,
  unclassifiedTurn,
} from "@request-agent/core";

import type { HandledMessage } from "./agent/handle-message.ts";
import { filedForReviewReply } from "./agent/reply.ts";

// Waits before handling a failed message again: the model may be restarting or busy.
export const defaultRetryDelaysMs = [60_000, 300_000];

// Waits before trying again what the database could not do, such as while it is down, until it
// answers: nothing could be recorded, so there is no number of attempts to stop at.
export const unrecordedRetryDelayMs = 300_000;

export type HandlingOutcome =
  { kind: "handled"; reply: string | null } | { kind: "retry"; delayMs: number; error: unknown };

// Handles a stored message, and makes sure it ends up somewhere: handled by the agent, retried
// later, or, after the last attempt, filed for a person without classification. The message is
// marked as handled only then, so a restart in between handles it again.
export async function handleReliably(
  db: Database,
  handle: (input: TurnInput) => Promise<HandledMessage>,
  input: TurnInput,
  retryDelaysMs: number[] = defaultRetryDelaysMs,
): Promise<HandlingOutcome> {
  try {
    const handled = await handle(input);
    // A message closed meanwhile, such as by an erasure, gets no answer.
    const marked = await markHandled(db, input.messageId, handled.reply);
    return { kind: "handled", reply: marked ? handled.reply : null };
  } catch (error) {
    const attempts = await recordFailedAttempt(db, input.messageId);
    if (attempts < maxHandlingAttempts) {
      const delayMs = retryDelaysMs[attempts - 1] ?? retryDelaysMs.at(-1) ?? 0;
      return { kind: "retry", delayMs, error };
    }
    const turn = await unclassifiedTurn(db, await prepareTurn(db, input));
    const filed = await fileUnhandledMessage(db, turn);
    const reply = filed === undefined ? null : filedForReviewReply(filed.reference);
    const marked = await markHandled(db, input.messageId, reply);
    return { kind: "handled", reply: marked ? reply : null };
  }
}

// Runs tasks one at a time, including the retries scheduled later, and tells when all are done. A
// task that fails is reported, and the next ones still run.
export function createSerialQueue(onError: (error: unknown) => void) {
  let chain = Promise.resolve();
  const pending = new Set<Promise<void>>();
  const push = (task: () => Promise<void>) => {
    chain = chain.then(task).catch(onError);
  };
  return {
    push,
    later: (delayMs: number, task: () => Promise<void>) => {
      const waiting = new Promise<void>((resolve) => {
        setTimeout(() => {
          push(task);
          resolve();
        }, delayMs);
      });
      pending.add(waiting);
      void waiting.then(() => pending.delete(waiting));
    },
    idle: async () => {
      // Retries can be scheduled, and tasks added, while waiting, so wait until none is left.
      let last: Promise<void>;
      do {
        // oxlint-disable-next-line no-await-in-loop
        await Promise.all(pending);
        // oxlint-disable-next-line no-await-in-loop
        await (last = chain);
      } while (pending.size > 0 || last !== chain);
    },
  };
}

export type SerialQueue = ReturnType<typeof createSerialQueue>;

export interface DeliveryLogger {
  error(message: string, error: unknown): void;
}

// Runs a task on the original of a stored message when its turn comes in the queue, so the
// originals of all the waiting messages are never in memory together. While the database cannot give
// it, the message waits and is tried again: it does not need a restart of the server.
export function pushWithOriginal(
  { db, queue, logger }: { db: Database; queue: SerialQueue; logger: DeliveryLogger },
  messageId: string,
  task: (original: unknown) => Promise<void>,
  retryDelayMs = unrecordedRetryDelayMs,
): void {
  const run = async (): Promise<void> => {
    let original: unknown;
    try {
      original = await originalOf(db, messageId);
    } catch (error) {
      logger.error(`Message ${messageId} could not be loaded, tried again later`, error);
      queue.later(retryDelayMs, run);
      return;
    }
    try {
      await task(original);
    } catch (error) {
      logger.error(`Message ${messageId} could not be resumed`, error);
    }
  };
  queue.push(run);
}

// Waits before sending an answer again: the mail server or Slack may be down for a while. After
// the last delay, the answer is tried again at that pace.
export const defaultSendRetryDelaysMs = [60_000, 300_000, 900_000];
// How long an answer is tried, counted from when its message was handled, as kept in the database:
// a restart does not start the count again.
export const maxSendDurationMs = 24 * 60 * 60 * 1000;

export interface Delivery<Sent> {
  // The inbound message the answer is for, which keeps the answer until it is sent.
  messageId: string;
  // Sends the answer through the channel. Undefined when the channel decides not to send it.
  send: () => Promise<Sent | undefined>;
  // Keeps the answer that went out in the conversation. A failure here is only logged: the answer
  // is out, and sending it again would send it twice.
  record: (sent: Sent) => Promise<void>;
  // Whether a failure will happen again whatever the wait, such as a Slack channel archived or an
  // address the mail server refuses: the answer is then given up at once.
  isPermanent?: (error: unknown) => boolean;
}

// Sends the answer of a handled message until it goes out. The answer was kept with the message
// when it was handled, so a channel that is down, or a restart, does not lose it. An answer that
// cannot go out, refused for good or failing for a day since its message was handled, is given up
// and reported: trying forever would fill the logs, and hurt the reputation of the mail server of
// the agent.
export function createReplyDelivery(
  db: Database,
  queue: SerialQueue,
  logger: DeliveryLogger,
  retryDelaysMs: number[] = defaultSendRetryDelaysMs,
  now: () => Date = () => new Date(),
) {
  // Whether the answer has waited too long. When the database cannot tell, it is tried again.
  async function tooOld(messageId: string): Promise<boolean> {
    const handledAt = await handledAtOf(db, messageId).catch(() => undefined);
    return handledAt !== undefined && now().getTime() - handledAt.getTime() >= maxSendDurationMs;
  }

  async function deliver<Sent>(delivery: Delivery<Sent>, attempt = 0): Promise<void> {
    let sent: Sent | undefined;
    try {
      sent = await delivery.send();
    } catch (error) {
      if ((delivery.isPermanent?.(error) ?? false) || (await tooOld(delivery.messageId))) {
        logger.error(
          `The answer to message ${delivery.messageId} was given up after ${attempt + 1} attempts: the request stays in the web interface`,
          error,
        );
        await markReplySent(db, delivery.messageId).catch((markError: unknown) => {
          logger.error(
            `The answer to message ${delivery.messageId} could not be given up`,
            markError,
          );
        });
        return;
      }
      const delayMs = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0;
      logger.error(`The answer to message ${delivery.messageId} will be sent again`, error);
      queue.later(delayMs, () => deliver(delivery, attempt + 1));
      return;
    }
    if (sent !== undefined) {
      await delivery.record(sent).catch((error: unknown) => {
        logger.error(`The answer to message ${delivery.messageId} was sent but not stored`, error);
      });
    }
    await markReplySent(db, delivery.messageId).catch((error: unknown) => {
      logger.error(`The answer to message ${delivery.messageId} could not be marked sent`, error);
    });
  }
  return deliver;
}
