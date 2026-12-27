import {
  classifyTurn,
  countAttempt,
  createRequest,
  formatReference,
  handledAtOf,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  maxHandlingAttempts,
  messages,
  prepareTurn,
  requests,
  storeInboundMessage,
  type TurnInput,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { describe, expect, it } from "vitest";

import { failingWhen } from "../test/failing-database.ts";
import { maxFailures } from "./lasting-failure.ts";
import { createHandling, createReplyDelivery, maxSendDurationMs } from "./reliable-handling.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();

async function received(): Promise<string> {
  const stored = await storeInboundMessage(getAppDatabase(), {
    channel: "SLACK",
    conversationExternalId: "C1:1",
    externalId: "C1:1",
    sender: "U1",
    bodyText: "Bonjour",
    raw: {},
    sentAt: new Date(),
  });
  return stored.messageId;
}

async function handledWithReply(reply: string): Promise<string> {
  const messageId = await received();
  await markHandled(getAppDatabase(), messageId, reply);
  return messageId;
}

function recordingLogger() {
  const errors: string[] = [];
  return { errors, logger: { error: (message: string) => errors.push(message) } };
}

const isSlackDown = () => Promise.reject(new Error("Slack is down"));
const nothingToRecord = () => Promise.resolve(undefined);
const isModelDown = () => Promise.reject(new Error("Model unavailable"));
const input = (messageId: string): TurnInput => ({
  messageId,
  trust: "VERIFIED",
  channelAddress: null,
});

// An agent that files the message, then fails before its answer, as when the model stops.
async function filesThenFails(turnInput: TurnInput): Promise<never> {
  const db = getAppDatabase();
  const turn = await classifyTurn(db, await prepareTurn(db, turnInput), {
    reviewThreshold: 0.8,
    classify: () =>
      Promise.resolve({
        type: "BUG",
        priority: "HIGH",
        title: "Le portail plante",
        summary: "",
        confidence: 0.9,
        model: "test-model",
        promptVersion: "test-prompt",
      }),
  });
  await createRequest(db, turn, {});
  throw new Error("Model unavailable");
}

describe("createHandling", () => {
  it("sends no answer for a message closed while the agent handled it, such as by an erasure", async () => {
    const messageId = await received();

    const outcome = await createHandling(getAppDatabase(), input(messageId), {
      handle: async () => {
        // Closed meanwhile, as an erasure does.
        await markHandled(getDatabase(), messageId);
        return { reply: "Votre demande est REQ-0001.", filedBySystem: false };
      },
    })();

    expect(outcome).toEqual({ kind: "handled", reply: null });
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("waits longer after each failure, then files the message for a person with the cause", async () => {
    const messageId = await received();
    const attempt = createHandling(getAppDatabase(), input(messageId), {
      handle: isModelDown,
      retryDelaysMs: [1000, 2000],
    });

    expect(await attempt()).toMatchObject({ kind: "retry", delayMs: 1000 });
    expect(await attempt()).toMatchObject({ kind: "retry", delayMs: 2000 });
    const last = await attempt();

    expect(last).toMatchObject({ kind: "handled", failure: new Error("Model unavailable") });
    const [request] = await getDatabase().select().from(requests);
    expect(request?.needsReview).toBe(true);
    expect(last).toHaveProperty(
      "reply",
      expect.stringContaining(formatReference(request?.number ?? 0)),
    );
  });

  it("files nothing for a person when the last attempt fails because the server stops", async () => {
    const messageId = await received();
    const stopping = new AbortController();
    const attempt = createHandling(getAppDatabase(), input(messageId), {
      handle: () => {
        stopping.abort();
        return isModelDown();
      },
      stopping: stopping.signal,
    });
    for (let earlier = 1; earlier < maxHandlingAttempts; earlier += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await countAttempt(getAppDatabase(), messageId);
    }

    expect(await attempt()).toMatchObject({ kind: "retry" });
    // One more, as if the server had started again: it is still the last one, and not one too many.
    await expect
      .poll(() => listUnhandledMessages(getAppDatabase(), "SLACK"))
      .toMatchObject([{ handlingAttempts: maxHandlingAttempts - 1 }]);
    expect(await getDatabase().select().from(requests)).toEqual([]);
  });

  it("does not run the agent when the server stopped while the attempt was counted", async () => {
    const messageId = await received();
    let calls = 0;

    const outcome = await createHandling(getAppDatabase(), input(messageId), {
      handle: () => {
        calls += 1;
        return Promise.resolve({ reply: null, filedBySystem: false });
      },
      stopping: AbortSignal.abort(),
    })();

    expect(outcome).toMatchObject({ kind: "retry" });
    expect(calls).toBe(0);
    // Taken back before the server closes its connections to the database.
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toMatchObject([
      { handlingAttempts: 0 },
    ]);
  });

  it("gives the sender the reference of the request filed before the agent failed", async () => {
    const messageId = await received();
    const handling = createHandling(getAppDatabase(), input(messageId), {
      handle: filesThenFails,
      retryDelaysMs: [0],
    });
    let last;
    for (let attempt = 1; attempt <= maxHandlingAttempts; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      last = await handling();
    }

    const [request, ...others] = await getDatabase().select().from(requests);
    expect(others).toEqual([]);
    expect(request).toMatchObject({ title: "Le portail plante", needsReview: true });
    expect(last).toMatchObject({
      kind: "handled",
      reply: `Votre message est enregistré sous la référence ${formatReference(request?.number ?? 0)}. Une personne de l'équipe va le traiter.`,
    });
  });

  it("files without running the agent a message that stopped the server at each attempt", async () => {
    const messageId = await received();
    for (let attempt = 1; attempt <= maxHandlingAttempts; attempt += 1) {
      // Counted when the work starts, then the process is killed.
      // oxlint-disable-next-line no-await-in-loop
      await countAttempt(getAppDatabase(), messageId);
    }
    let calls = 0;

    const outcome = await createHandling(getAppDatabase(), input(messageId), {
      handle: () => {
        calls += 1;
        return Promise.resolve({ reply: null, filedBySystem: false });
      },
    })();

    expect(calls).toBe(0);
    expect(outcome).toMatchObject({
      kind: "handled",
      failure: new Error("The process stopped each time it handled this message"),
    });
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });
});

const answered = () =>
  Promise.resolve({ reply: "Vos horaires : 9 h à 18 h.", filedBySystem: false });

describe("createHandling, when the sender will not read the answer", () => {
  it.each([
    { answerAs: "NOTICE", reply: "Vos horaires : 9 h à 18 h.", filed: 1 },
    { answerAs: "NOTHING", reply: null, filed: 1 },
    { answerAs: "ANSWER", reply: "Vos horaires : 9 h à 18 h.", filed: 0 },
  ] as const)(
    "gives the question to the team when the answer is read as $answerAs",
    async ({ answerAs, reply, filed }) => {
      const messageId = await received();

      const outcome = await createHandling(getAppDatabase(), input(messageId), {
        handle: answered,
        answerAs: () => answerAs,
      })();

      expect(outcome).toEqual({ kind: "handled", reply });
      const filedRequests = await getDatabase().select().from(requests);
      expect(filedRequests.map((request) => request.needsReview)).toEqual(
        Array.from({ length: filed }, () => true),
      );
    },
  );

  it("decides it once, so an answer is counted once when the database fails", async () => {
    const messageId = await received();
    let decided = 0;
    let failures = 0;
    // The database fails once, when the question is filed.
    const failsOnce = () => decided === 1 && (failures += 1) === 1;
    const handling = createHandling(
      failingWhen(getAppDatabase(), "transaction", failsOnce),
      input(messageId),
      {
        handle: answered,
        answerAs: () => {
          decided += 1;
          return "NOTHING";
        },
      },
    );
    await expect(handling()).rejects.toThrow("Connection terminated");

    expect(await handling()).toEqual({ kind: "handled", reply: null });
    expect(decided).toBe(1);
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });
});

describe("createHandling, when something cannot be stored", () => {
  it("does not run the agent again when only the end of its work could not be stored", async () => {
    const messageId = await received();
    let calls = 0;
    let isDown = false;
    const db = failingWhen(getAppDatabase(), "update", () => isDown);
    const handling = createHandling(db, input(messageId), {
      handle: () => {
        calls += 1;
        isDown = true;
        return Promise.resolve({ reply: "Votre demande est REQ-0001.", filedBySystem: false });
      },
    });

    await expect(handling()).rejects.toThrow("Connection terminated");
    isDown = false;

    expect(await handling()).toEqual({ kind: "handled", reply: "Votre demande est REQ-0001." });
    expect(calls).toBe(1);
  });

  it("files without its texts a message the database keeps refusing", async () => {
    const messageId = await received();
    let refusals = 0;
    const db = failingWhen(getAppDatabase(), "transaction", () => (refusals += 1) <= maxFailures);
    const handling = createHandling(db, input(messageId), {
      handle: isModelDown,
      withoutAgent: "UNREADABLE",
    });

    await expect(handling()).rejects.toThrow("Connection terminated");
    await expect(handling()).rejects.toThrow("Connection terminated");
    expect(await handling()).toEqual({ kind: "handled", reply: null });

    expect(await getDatabase().select().from(requests)).toMatchObject([
      { title: "Message à lire dans sa conversation", needsReview: true },
    ]);
  });

  it("stores an answer with a character that PostgreSQL refuses", async () => {
    const messageId = await received();

    await createHandling(getAppDatabase(), input(messageId), {
      handle: () => Promise.resolve({ reply: "Bonjour\0", filedBySystem: false }),
    })();

    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toHaveLength(1);
    const [row] = await getDatabase().select({ reply: messages.pendingReply }).from(messages);
    expect(row?.reply).toBe("Bonjour\u{FFFD}");
  });

  it("keeps the cause of the last failure when filing the message fails too", async () => {
    const messageId = await received();
    let refusals = 0;
    const db = failingWhen(getAppDatabase(), "transaction", () => (refusals += 1) <= 1);
    const handling = createHandling(db, input(messageId), {
      handle: isModelDown,
      retryDelaysMs: [0],
    });

    await handling();
    await handling();
    await expect(handling()).rejects.toThrow("Connection terminated");

    expect(await handling()).toMatchObject({ failure: new Error("Model unavailable") });
  });
});

describe("createReplyDelivery", () => {
  it("does not send an answer erased while it waited", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    let attempts = 0;
    const deliver = createReplyDelivery(
      getAppDatabase(),
      recordingLogger().logger,
      [1000],
    )({
      messageId,
      send: () => {
        attempts += 1;
        return isSlackDown();
      },
    });

    expect(await deliver()).toBe(1000);
    await getDatabase().update(messages).set({ pendingReply: null });
    expect(await deliver()).toBeUndefined();

    expect(attempts).toBe(1);
  });

  it("counts the day from the database, so a restart does not try an old answer for a day more", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const { logger, errors } = recordingLogger();
    const afterRestart = createReplyDelivery(
      getAppDatabase(),
      logger,
      [1000],
      1000,
      () => new Date(Date.now() + maxSendDurationMs),
    )({ messageId, send: isSlackDown });

    expect(await afterRestart()).toBeUndefined();

    expect(errors.at(-1)).toContain("was given up after 1 attempts");
  });

  it("sends the answer again until the channel takes it, then no longer keeps it", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const { logger, errors } = recordingLogger();
    let attempts = 0;
    let recorded = 0;
    const deliver = createReplyDelivery(
      getAppDatabase(),
      logger,
      [1000, 2000],
    )({
      messageId,
      send: () => {
        attempts += 1;
        return attempts < 4
          ? isSlackDown()
          : Promise.resolve(async () => {
              await handledAtOf(getAppDatabase(), messageId);
              recorded += 1;
            });
      },
    });

    // The last wait is the pace of the next attempts.
    expect([await deliver(), await deliver(), await deliver()]).toEqual([1000, 2000, 2000]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toHaveLength(1);
    expect(await deliver()).toBeUndefined();

    expect(attempts).toBe(4);
    expect(recorded).toBe(1);
    expect(errors).toHaveLength(3);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("gives up at once an answer refused for good, and keeps the request for the team", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const { logger, errors } = recordingLogger();
    const deliver = createReplyDelivery(
      getAppDatabase(),
      logger,
    )({
      messageId,
      send: () => Promise.reject(new Error("is_archived")),
      isPermanent: (error) => error instanceof Error && error.message === "is_archived",
    });

    expect(await deliver()).toBeUndefined();

    expect(errors).toEqual([
      `The answer to message ${messageId} was given up after 1 attempts: the request stays in the web interface`,
    ]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("gives up an answer that still fails a day after its message was handled", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const { logger, errors } = recordingLogger();
    let clock = Date.now();
    const deliver = createReplyDelivery(
      getAppDatabase(),
      logger,
      [1000],
      1000,
      () => new Date(clock),
    )({ messageId, send: isSlackDown });

    expect(await deliver()).toBe(1000);
    // Counted from the database, so a restart does not start the day again.
    clock += maxSendDurationMs;
    expect(await deliver()).toBeUndefined();

    expect(errors.at(-1)).toContain("was given up after 2 attempts");
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("does not send again an answer that went out while the database was down", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const { logger, errors } = recordingLogger();
    let sent = 0;
    let recorded = 0;
    let isDown = true;
    const deliver = createReplyDelivery(
      failingWhen(getAppDatabase(), "update", () => isDown),
      logger,
      [1000],
      3000,
    )({
      messageId,
      send: () => {
        sent += 1;
        return Promise.resolve(() => {
          recorded += 1;
          // The database goes away again between the two writes.
          return recorded === 1 ? Promise.reject(new Error("down")) : Promise.resolve();
        });
      },
    });

    expect(await deliver()).toBe(3000);
    isDown = false;
    expect(await deliver()).toBe(3000);
    expect(await deliver()).toBeUndefined();

    expect(sent).toBe(1);
    expect(recorded).toBe(2);
    expect(errors).toEqual([
      `The end of the answer to message ${messageId} could not be stored`,
      `The end of the answer to message ${messageId} could not be stored`,
    ]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("forgets an answer the channel decided not to send", async () => {
    const messageId = await handledWithReply("Votre demande est REQ-0001.");
    const deliver = createReplyDelivery(
      getAppDatabase(),
      recordingLogger().logger,
    )({ messageId, send: nothingToRecord });

    expect(await deliver()).toBeUndefined();

    const [row] = await getDatabase().select({ reply: messages.pendingReply }).from(messages);
    expect(row?.reply).toBeNull();
  });
});
