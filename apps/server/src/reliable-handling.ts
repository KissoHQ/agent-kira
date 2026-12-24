import {
  countAttempt,
  type Database,
  fileFailedMessage,
  fileUnhandledMessage,
  handledAtOf,
  markHandled,
  markReplySent,
  maxHandlingAttempts,
  prepareTurn,
  type TurnInput,
  unclassifiedTurn,
} from "@request-agent/core";

import type { HandledMessage } from "./agent/handle-message.ts";
import { filedForReviewReply } from "./agent/reply.ts";
import type { Task } from "./fair-queue.ts";

// Waits before handling a failed message again: the model may be restarting or busy.
export const defaultRetryDelaysMs = [60_000, 300_000];

// Waits before trying again what the database could not do, such as while it is down, until it
// answers: nothing could be recorded, so there is no number of attempts to stop at.
export const unrecordedRetryDelayMs = 300_000;

export type HandlingOutcome =
  // The failure is the one of the last attempt, when the message was filed for a person.
  | { kind: "handled"; reply: string | null; failure?: unknown }
  | { kind: "retry"; delayMs: number; error: unknown };

// Handles a stored message, and makes sure it ends up somewhere: handled by the agent, retried
// later, or, after the last attempt, given to a person, on the request an attempt filed for it or on
// a new one without classification. Its sender then gets the reference, written by code. The message
// is marked as handled only then, so a restart in between handles it again. It throws when the
// database is down: nothing could be recorded, and the message must be given again later.
export async function handleReliably(
  db: Database,
  handle: (input: TurnInput) => Promise<HandledMessage>,
  input: TurnInput,
  retryDelaysMs: number[] = defaultRetryDelaysMs,
): Promise<HandlingOutcome> {
  const attempts = await countAttempt(db, input.messageId);
  // More attempts than allowed: the last ones never ended, since the process stopped with them.
  let failure: unknown = new Error("The process stopped each time it handled this message");
  if (attempts <= maxHandlingAttempts) {
    try {
      const handled = await handle(input);
      // A message closed meanwhile, such as by an erasure, gets no answer.
      const marked = await markHandled(db, input.messageId, handled.reply);
      return { kind: "handled", reply: marked ? handled.reply : null };
    } catch (error) {
      if (attempts < maxHandlingAttempts) {
        const delayMs = retryDelaysMs[attempts - 1] ?? retryDelaysMs.at(-1) ?? 0;
        return { kind: "retry", delayMs, error };
      }
      failure = error;
    }
  }
  const turn = await unclassifiedTurn(db, await prepareTurn(db, input));
  const { reference } = await fileFailedMessage(db, turn);
  const reply = filedForReviewReply(reference);
  const marked = await markHandled(db, input.messageId, reply);
  return { kind: "handled", reply: marked ? reply : null, failure };
}

// Files for a person a message that could not be read. Its text only says where to find it, so the
// agent has nothing to do with it, and its sender, who is not known, gets no answer.
export async function fileUnreadable(db: Database, input: TurnInput): Promise<HandlingOutcome> {
  const turn = await unclassifiedTurn(db, await prepareTurn(db, input));
  await fileUnhandledMessage(db, turn, "UNREADABLE");
  await markHandled(db, input.messageId);
  return { kind: "handled", reply: null };
}

export interface DeliveryLogger {
  error(message: string, error: unknown): void;
}

// Waits before sending an answer again: the mail server or Slack may be down for a while. After
// the last delay, the answer is tried again at that pace.
export const defaultSendRetryDelaysMs = [60_000, 300_000, 900_000];
// How long an answer is tried, counted from when its message was handled, as kept in the database:
// a restart does not start the count again.
export const maxSendDurationMs = 24 * 60 * 60 * 1000;

export interface Delivery {
  // The inbound message the answer is for, which keeps the answer until it is sent.
  messageId: string;
  // Sends the answer through the channel, and gives what keeps the answer that went out in the
  // conversation, or undefined when nothing has to be kept.
  send: () => Promise<(() => Promise<void>) | undefined>;
  // Whether a failure will happen again whatever the wait, such as a Slack channel archived or an
  // address the mail server refuses: the answer is then given up at once.
  isPermanent?: (error: unknown) => boolean;
}

// Sends the answer of a handled message until it goes out. The answer was kept with the message
// when it was handled, so a channel that is down, or a restart, does not lose it. An answer that
// cannot go out, refused for good or failing for a day since its message was handled, is given up
// and reported: trying forever would fill the logs, and hurt the reputation of the mail server of
// the agent. An answer that went out is never sent again: only what is left to record is tried again.
export function createReplyDelivery(
  db: Database,
  logger: DeliveryLogger,
  retryDelaysMs: number[] = defaultSendRetryDelaysMs,
  recordRetryDelayMs = unrecordedRetryDelayMs,
  now: () => Date = () => new Date(),
) {
  // Whether the answer has waited too long. When the database cannot tell, it is tried again.
  async function tooOld(messageId: string): Promise<boolean> {
    const handledAt = await handledAtOf(db, messageId).catch(() => undefined);
    return handledAt !== undefined && now().getTime() - handledAt.getTime() >= maxSendDurationMs;
  }

  return function deliveryTask({ messageId, send, isPermanent }: Delivery): Task {
    let attempts = 0;
    let isOver = false;
    let isMarked = false;
    let record: (() => Promise<void>) | undefined;

    // Gives the wait before the next attempt, or undefined when there will be none.
    async function trySending(): Promise<number | undefined> {
      attempts += 1;
      try {
        record = await send();
        return undefined;
      } catch (error) {
        if ((isPermanent?.(error) ?? false) || (await tooOld(messageId))) {
          logger.error(
            `The answer to message ${messageId} was given up after ${attempts} attempts: the request stays in the web interface`,
            error,
          );
          return undefined;
        }
        logger.error(`The answer to message ${messageId} will be sent again`, error);
        return retryDelaysMs[Math.min(attempts, retryDelaysMs.length) - 1] ?? 0;
      }
    }

    return async () => {
      if (!isOver) {
        const delayMs = await trySending();
        if (delayMs !== undefined) {
          return delayMs;
        }
        isOver = true;
      }
      try {
        // First of all, so a restart does not send it again.
        if (!isMarked) {
          await markReplySent(db, messageId);
          isMarked = true;
        }
        await record?.();
        return undefined;
      } catch (error) {
        logger.error(`The end of the answer to message ${messageId} could not be stored`, error);
        return (await tooOld(messageId)) ? undefined : recordRetryDelayMs;
      }
    };
  };
}
