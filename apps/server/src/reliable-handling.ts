import {
  type ClassifiedTurn,
  countAttempt,
  type Database,
  fileFailedMessage,
  fileMessageBeyondLimit,
  fileUnhandledMessage,
  forgetAttempt,
  handledAtOf,
  markHandled,
  markReplySent,
  type MessageLimit,
  messageToResume,
  maxHandlingAttempts,
  prepareTurn,
  textlessTurn,
  requestReferenceOf,
  type TurnInput,
  unclassifiedTurn,
} from "@request-agent/core";

import type { HandledMessage } from "./agent/handle-message.ts";
import { filedForReviewReply } from "./agent/reply.ts";
import type { Task } from "./fair-queue.ts";
import { createFailureCheck } from "./lasting-failure.ts";

// Waits before handling a failed message again: the model may be restarting or busy.
export const defaultRetryDelaysMs = [60_000, 300_000];

// Waits before trying again what the database could not do, such as while it is down, until it
// answers: nothing could be recorded, so there is no number of attempts to stop at.
export const unrecordedRetryDelayMs = 300_000;

export type HandlingOutcome =
  // The failure is the one of the last attempt, when the message was filed for a person.
  | { kind: "handled"; reply: string | null; failure?: unknown }
  | { kind: "retry"; delayMs: number; error: unknown };

export interface HandlingOptions {
  // Runs the agent on a stored message.
  handle: (input: TurnInput) => Promise<HandledMessage>;
  // Why the message goes to a person without the agent. The text of one that could not be read only says
  // where to find it, and its sender, who is not known, gets no answer. Neither does the sender of one
  // whose channel is unplugged. The sender of one beyond a limit gets the reference.
  withoutAgent?: "UNREADABLE" | "UNPLUGGED" | { beyond: MessageLimit } | undefined;
  // What the sender will read of the answer, decided once: the answer itself, a fixed notice in its
  // place, or nothing. The answer by default.
  answerAs?: () => "ANSWER" | "NOTICE" | "NOTHING";
  retryDelaysMs?: number[] | undefined;
  // Aborted when the server stops as asked. The attempt it cuts does not count: with a slow model, a
  // few updates would otherwise use up the attempts of a message that has no problem.
  stopping?: AbortSignal | undefined;
}

// Handles a stored message, and makes sure it ends up somewhere: handled by the agent, retried
// later, or, after the last attempt, given to a person, on the request an attempt filed for it or on
// a new one without classification. Its sender then gets the reference, written by code. The message
// is marked as handled only then, so a restart in between handles it again. An attempt throws when
// nothing could be recorded, such as while the database is down: the next one goes on from there,
// without running the agent again when it had finished.
export function createHandling(
  db: Database,
  input: TurnInput,
  {
    handle,
    withoutAgent,
    answerAs = () => "ANSWER",
    retryDelaysMs = defaultRetryDelaysMs,
    stopping,
  }: HandlingOptions,
): () => Promise<HandlingOutcome> {
  const isLasting = createFailureCheck(db);
  let ended: { reply: string | null; failure?: unknown } | undefined;
  let readAs: ReturnType<typeof answerAs> | undefined;
  // More attempts than allowed: the last ones never ended, since the process stopped with them.
  let failure: unknown = new Error("The process stopped each time it handled this message");

  // Files the message with its texts, or without them when they are what cannot be stored.
  async function file<Filed>(save: (turn: ClassifiedTurn) => Promise<Filed>): Promise<Filed> {
    const turn = await prepareTurn(db, input);
    try {
      return await save(await unclassifiedTurn(db, turn));
    } catch (error) {
      if (await isLasting(error)) {
        return save(textlessTurn(turn));
      }
      throw error;
    }
  }

  const forget = () =>
    forgetAttempt(db, input.messageId).catch(() => {
      // The database is down as the server stops: the attempt counts, and the next start goes on.
    });

  // Runs the agent for an attempt already counted.
  async function handleOnce(): Promise<HandledMessage> {
    // Stopped while the attempt was being counted.
    if (stopping?.aborted === true) {
      await forget();
      throw new Error("The server stops");
    }
    let forgotten: Promise<void> | undefined;
    const onStop = () => {
      forgotten = forget();
    };
    stopping?.addEventListener("abort", onStop, { once: true });
    try {
      return await handle(input);
    } finally {
      stopping?.removeEventListener("abort", onStop);
      // Before the server closes its connections to the database.
      await forgotten;
    }
  }

  async function attempt(): Promise<HandlingOutcome> {
    if (withoutAgent !== undefined) {
      if (typeof withoutAgent === "string") {
        await file((turn) => fileUnhandledMessage(db, turn, withoutAgent));
        return { kind: "handled", reply: null };
      }
      await file((turn) => fileMessageBeyondLimit(db, turn, input.trust, withoutAgent.beyond));
      // Read from the database: the message may have been filed before a restart.
      const reference = await requestReferenceOf(db, input.messageId);
      const reply = reference === undefined ? null : filedForReviewReply(reference);
      return { kind: "handled", reply };
    }
    const attempts = await countAttempt(db, input.messageId);
    if (attempts <= maxHandlingAttempts) {
      try {
        const { reply } = await handleOnce();
        return { kind: "handled", reply };
      } catch (error) {
        if (attempts < maxHandlingAttempts || stopping?.aborted === true) {
          const delayMs = retryDelaysMs[attempts - 1] ?? retryDelaysMs.at(-1) ?? 0;
          return { kind: "retry", delayMs, error };
        }
        failure = error;
      }
    }
    const { reference } = await file((turn) => fileFailedMessage(db, turn));
    return { kind: "handled", reply: filedForReviewReply(reference), failure };
  }

  return async () => {
    if (ended === undefined) {
      const outcome = await attempt();
      if (outcome.kind === "retry") {
        return outcome;
      }
      ended = outcome;
    }
    if (ended.reply !== null) {
      readAs ??= answerAs();
      // The answer of the agent will not be read: a question it answered without filing a request
      // goes to the team, so it is not lost.
      if (readAs !== "ANSWER") {
        await file((turn) => fileUnhandledMessage(db, turn));
      }
      if (readAs === "NOTHING") {
        ended = { ...ended, reply: null };
      }
    }
    // A message closed meanwhile, such as by an erasure, gets no answer.
    const isMarked = await markHandled(db, input.messageId, ended.reply);
    return { kind: "handled", ...ended, reply: isMarked ? ended.reply : null };
  };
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
  // Finds an answer that already went out, and gives what keeps it, for a channel where a copy would be
  // seen. Asked before an attempt that follows another one: that one may have gone out without a word
  // from the channel, or the server may have stopped before it was recorded.
  findSent?: () => Promise<(() => Promise<void>) | undefined>;
  // The last run of the server may have sent it.
  isResumed?: boolean;
  // Whether a failure will happen again whatever the wait, such as a Slack channel archived or an
  // address the mail server refuses: the answer is then given up at once.
  isPermanent?: (error: unknown) => boolean;
}

// Sends the answer of a handled message until it goes out. The answer was kept with the message
// when it was handled, so a channel that is down, or a restart, does not lose it. An answer that
// cannot go out, refused for good or failing for a day since its message was handled, is given up
// and reported: trying forever would fill the logs, and hurt the reputation of the mail server of
// the agent. An answer known to be out is never sent again: only what is left to record is tried again.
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

  return function deliveryTask({
    messageId,
    send,
    findSent,
    isResumed = false,
    isPermanent,
  }: Delivery): Task {
    let attempts = 0;
    let isOver = false;
    let isMarked = false;
    let record: (() => Promise<void>) | undefined;

    // Gives the wait before the next attempt, or undefined when there will be none.
    async function trySending(): Promise<number | undefined> {
      attempts += 1;
      try {
        // Erased while it waited, such as with the person it is for: it must not go out.
        if (attempts > 1 && (await messageToResume(db, messageId))?.pendingReply == null) {
          return undefined;
        }
        const mayBeSent = isResumed || attempts > 1;
        record = (mayBeSent ? await findSent?.() : undefined) ?? (await send());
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
