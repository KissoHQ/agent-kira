import {
  countAttempt,
  type Database,
  events,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  messages,
  requests,
  storeInboundMessage,
  type TurnInput,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { describe, expect, it } from "vitest";

import { failingWhen } from "../test/failing-database.ts";
import { agentRates } from "./agent-quota.ts";
import type { HandledMessage } from "./agent/handle-message.ts";
import { createInbox, type Identity, type InboxOptions } from "./inbox.ts";
import type { Stop } from "./shutdown.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();

const known: Identity = { trust: "VERIFIED", isKnown: true };
const stranger: Identity = { trust: "UNVERIFIED", isKnown: false };

// A message of the tests is known by its name, such as "paul 1", which starts with its sender.
const senderOf = (name: string) => name.split(" ")[0] ?? "";

async function store(name: string): Promise<string> {
  const stored = await storeInboundMessage(getAppDatabase(), {
    channel: "SLACK",
    conversationExternalId: `C1:${name}`,
    externalId: name,
    sender: senderOf(name),
    bodyText: "Bonjour",
    raw: { name },
    sentAt: new Date(),
  });
  return stored.messageId;
}

function startInbox(options: Partial<InboxOptions<string>> = {}) {
  const handled: string[] = [];
  const sent: string[] = [];
  const left: string[] = [];
  const inbox = createInbox<string>({
    channel: "SLACK",
    db: getAppDatabase(),
    logger: { info: () => {}, error: () => {} },
    read: ({ externalId, raw }) =>
      typeof raw === "object" && raw !== null && "name" in raw ? externalId : undefined,
    identify: (name) => Promise.resolve(senderOf(name) === "stranger" ? stranger : known),
    channelAddress: () => null,
    answer: ({ message, reply }) =>
      Promise.resolve({
        send: () => {
          sent.push(`${message}: ${reply}`);
          return Promise.resolve(undefined);
        },
      }),
    onHandled: (messageId) => left.push(messageId),
    // Retries come at once, so the tests do not wait.
    retryDelaysMs: [1, 1],
    unrecordedRetryDelayMs: 1,
    sendRetryDelaysMs: [1],
    ...options,
    handle: async (input, identity) => {
      const [row] = await getDatabase()
        .select({ id: messages.id, name: messages.externalId })
        .from(messages)
        .then((rows) => rows.filter(({ id }) => id === input.messageId));
      handled.push(row?.name ?? "");
      return options.handle?.(input, identity) ?? { reply: "ok", filedBySystem: false };
    },
  });
  async function receive(name: string): Promise<string> {
    const messageId = await store(name);
    inbox.accept(messageId, senderOf(name));
    return messageId;
  }
  return { ...inbox, receive, handled, sent, left };
}

const reasonsOf = async () => {
  const rows = await getDatabase().select({ data: events.data }).from(events);
  return rows.map(({ data }) => JSON.stringify(data));
};

// The attempts already made at each message not handled yet.
const attemptsLeft = async () => {
  const unhandled = await listUnhandledMessages(getAppDatabase(), "SLACK");
  return unhandled.map(({ handlingAttempts }) => handlingAttempts);
};

const never = () => new Promise<HandledMessage>(() => {});

describe("createInbox", () => {
  it("files the messages of a stranger beyond the quota for a person, without the agent", async () => {
    const inbox = startInbox();
    const { max } = agentRates.stranger;
    for (let index = 0; index <= max; index += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await inbox.receive(`stranger ${index}`);
    }
    await inbox.receive("paul 1");
    await inbox.idle();

    expect(inbox.handled).toHaveLength(max + 1);
    expect(inbox.handled).toContain("paul 1");
    const [request] = await getDatabase().select().from(requests);
    expect(inbox.sent.find((text) => text.startsWith(`stranger ${max}:`))).toContain("REQ-");
    expect(request).toMatchObject({ needsReview: true });
    expect((await reasonsOf()).join(" ")).toContain("TOO_MANY_MESSAGES");
    expect((await reasonsOf()).join(" ")).toContain('"limit":"SENDER"');
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("counts a message once, whatever the number of attempts", async () => {
    const failures = new Map<string, number>();
    const inbox = startInbox({
      handle: ({ messageId }) => {
        const failed = failures.get(messageId) ?? 0;
        failures.set(messageId, failed + 1);
        return failed === 0
          ? Promise.reject(new Error("The model is busy"))
          : Promise.resolve({ reply: "ok", filedBySystem: false });
      },
    });
    for (let index = 0; index < agentRates.stranger.max; index += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await inbox.receive(`stranger ${index}`);
    }
    await inbox.idle();

    expect(inbox.sent.every((text) => text.endsWith(": ok"))).toBe(true);
    expect(inbox.sent).toHaveLength(agentRates.stranger.max);
  });

  it("never makes a known person wait for the messages of strangers, and drops none", async () => {
    const work = Promise.withResolvers<undefined>();
    let isFirst = true;
    const inbox = startInbox({
      handle: async () => {
        // The first message of the strangers takes long.
        if (isFirst) {
          isFirst = false;
          await work.promise;
        }
        return { reply: "ok", filedBySystem: false };
      },
    });

    await inbox.receive("stranger 1");
    await expect.poll(() => inbox.handled).toEqual(["stranger 1"]);
    await inbox.receive("stranger 2");
    await inbox.receive("paul 1");
    await expect.poll(() => inbox.sent).toEqual(["paul 1: ok"]);
    work.resolve(undefined);
    await inbox.idle();

    expect(inbox.handled).toEqual(["stranger 1", "paul 1", "stranger 2"]);
    expect(inbox.sent).toHaveLength(3);
  });

  it("takes up after a restart the message interrupted and those that waited, in their order", async () => {
    const stopped = startInbox({ handle: never });
    await stopped.receive("paul 1");
    await stopped.receive("paul 2");
    await stopped.receive("paul 3");
    await expect.poll(() => stopped.handled).toEqual(["paul 1"]);

    const restarted = startInbox();
    expect(await restarted.resumed).toHaveLength(3);
    await restarted.idle();

    expect(restarted.handled).toEqual(["paul 1", "paul 2", "paul 3"]);
    expect(restarted.sent).toEqual(["paul 1: ok", "paul 2: ok", "paul 3: ok"]);
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("does nothing after a restart for the messages already handled and answered", async () => {
    const first = startInbox();
    await first.receive("paul 1");
    await first.idle();

    const restarted = startInbox();
    await restarted.idle();

    expect(restarted.handled).toEqual([]);
    expect(restarted.sent).toEqual([]);
  });

  it("sends after a restart an answer kept but not sent, without handling its message again", async () => {
    const messageId = await store("paul 1");
    await markHandled(getAppDatabase(), messageId, "Votre demande est REQ-0001.");

    const restarted = startInbox();
    await restarted.idle();

    expect(restarted.handled).toEqual([]);
    expect(restarted.sent).toEqual(["paul 1: Votre demande est REQ-0001."]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("files for a person the message that stops the server each time it is handled", async () => {
    const messageId = await store("paul 1");
    for (let start = 0; start < 3; start += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await countAttempt(getAppDatabase(), messageId);
    }

    const restarted = startInbox();
    await restarted.idle();

    expect(restarted.handled).toEqual([]);
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    expect(restarted.sent[0]).toContain("REQ-");
  });

  it("ends the message in progress when it stops, starts no other, and counts no attempt", async () => {
    const answer = Promise.withResolvers<HandledMessage>();
    const stops: Stop[] = [];
    const inbox = startInbox({
      handle: () => answer.promise,
      onStop: (stop) => stops.push(stop),
    });
    await inbox.receive("paul 1");
    await inbox.receive("paul 2");
    await expect.poll(() => inbox.handled).toEqual(["paul 1"]);

    let isStopped = false;
    const stopped = Promise.all(stops.map((stop) => stop())).then(() => (isStopped = true));
    // What is cut here, by the time limit of the stop, starts again from the first attempt.
    await expect.poll(attemptsLeft).toEqual([0, 0]);
    expect(isStopped).toBe(false);
    answer.resolve({ reply: "ok", filedBySystem: false });
    await stopped;

    expect(inbox.handled).toEqual(["paul 1"]);
    expect(await attemptsLeft()).toEqual([0]);

    const restarted = startInbox();
    await restarted.idle();
    expect(restarted.handled).toEqual(["paul 2"]);
    expect(restarted.sent.toSorted()).toEqual(["paul 1: ok", "paul 2: ok"]);
  });

  it("handles once a message given several times", async () => {
    const inbox = startInbox();
    const messageId = await inbox.receive("paul 1");
    inbox.accept(messageId, "paul");
    await inbox.idle();
    // Given again once handled, such as an email the mail server gives after a cut.
    inbox.accept(messageId, "paul");
    await inbox.idle();

    expect(inbox.handled).toEqual(["paul 1"]);
    expect(inbox.sent).toEqual(["paul 1: ok"]);
  });

  it("handles once a message received while the waiting ones are being listed", async () => {
    // The database cannot list the messages until this one is stored and given.
    let isDown = true;
    const db: Database = failingWhen(getAppDatabase(), "select", () => isDown);
    const inbox = startInbox({ db });
    await inbox.receive("paul 1");
    isDown = false;
    expect(await inbox.resumed).toEqual([]);
    await inbox.idle();

    expect(inbox.handled).toEqual(["paul 1"]);
    expect(inbox.left).toHaveLength(1);
  });

  it("waits for the database at startup, then takes up what waited", async () => {
    await store("paul 1");
    let refusals = 0;
    const restarted = startInbox({
      db: failingWhen(getAppDatabase(), "select", () => (refusals += 1) <= 6),
    });
    await restarted.idle();

    expect(restarted.handled).toEqual(["paul 1"]);
  });

  it("checks a sender again later, and gives them the trust of that check", async () => {
    const inputs: TurnInput[] = [];
    let checks = 0;
    const inbox = startInbox({
      identify: () => Promise.resolve(undefined),
      checkAgain: () => {
        checks += 1;
        return Promise.resolve(checks < 3 ? undefined : known);
      },
      handle: (input) => {
        inputs.push(input);
        return Promise.resolve({ reply: null, filedBySystem: false });
      },
    });
    await inbox.receive("paul 1");
    await inbox.idle();

    expect(checks).toBe(3);
    expect(inputs.map(({ trust }) => trust)).toEqual(["VERIFIED"]);
  });

  it("does not verify a sender who could never be checked, and still handles their message", async () => {
    const inputs: TurnInput[] = [];
    const inbox = startInbox({
      identify: () => Promise.resolve(undefined),
      handle: (input) => {
        inputs.push(input);
        return Promise.resolve({ reply: null, filedBySystem: false });
      },
    });
    await inbox.receive("paul 1");
    await inbox.idle();

    expect(inputs.map(({ trust }) => trust)).toEqual(["UNVERIFIED"]);
  });

  it("closes a message whose original is gone, and tells it left", async () => {
    const messageId = await store("paul 1");
    await getDatabase().update(messages).set({ raw: {} });

    const inbox = startInbox();
    await inbox.idle();

    expect(inbox.handled).toEqual([]);
    expect(inbox.left).toEqual([messageId]);
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("goes on handling messages while an answer cannot be sent", async () => {
    let isMailDown = true;
    const sent: string[] = [];
    const inbox = startInbox({
      answer: ({ message }) =>
        Promise.resolve({
          send: () => {
            if (isMailDown && message === "paul 1") {
              return Promise.reject(new Error("The mail server is down"));
            }
            sent.push(message);
            return Promise.resolve(undefined);
          },
        }),
    });
    await inbox.receive("paul 1");
    await inbox.receive("anna 1");
    await expect.poll(() => sent).toEqual(["anna 1"]);
    isMailDown = false;
    await inbox.idle();

    expect(sent).toEqual(["anna 1", "paul 1"]);
  });

  it("sends the answer when the news that the message was handled got lost", async () => {
    let isLost = true;
    const inbox = startInbox({
      handle: async ({ messageId }) => {
        // The answer is kept, then the connection breaks before the server knows it.
        await markHandled(getAppDatabase(), messageId, "ok");
        if (isLost) {
          isLost = false;
          throw new Error("Connection terminated");
        }
        return { reply: "ok", filedBySystem: false };
      },
    });
    await inbox.receive("paul 1");
    await inbox.idle();

    expect(inbox.handled).toEqual(["paul 1"]);
    expect(inbox.sent).toEqual(["paul 1: ok"]);
    expect(inbox.left).toHaveLength(1);
  });

  it("never makes a known person wait while the sender of another message is checked", async () => {
    const dns = Promise.withResolvers<Identity>();
    const inbox = startInbox({
      identify: (name) => Promise.resolve(senderOf(name) === "stranger" ? undefined : known),
      checkAgain: () => dns.promise,
    });
    await inbox.receive("stranger 1");
    await inbox.receive("paul 1");

    await expect.poll(() => inbox.sent).toEqual(["paul 1: ok"]);
    dns.resolve(stranger);
    await inbox.idle();

    expect(inbox.sent).toEqual(["paul 1: ok", "stranger 1: ok"]);
  });

  it("sends the next answers to a person while one of them is refused", async () => {
    let isRefused = true;
    const sent: string[] = [];
    const inbox = startInbox({
      answer: ({ message }) =>
        Promise.resolve({
          send: () => {
            if (isRefused && message === "paul 1") {
              return Promise.reject(new Error("The channel refuses it"));
            }
            sent.push(message);
            return Promise.resolve(undefined);
          },
        }),
    });
    await inbox.receive("paul 1");
    await inbox.receive("paul 2");
    await expect.poll(() => sent).toEqual(["paul 2"]);
    isRefused = false;
    await inbox.idle();

    expect(sent).toEqual(["paul 2", "paul 1"]);
  });

  it("does not let an unreadable message hold back the next ones", async () => {
    let refusals = 0;
    // The database refuses to file the first one, twice.
    const db = failingWhen(getAppDatabase(), "transaction", () => {
      refusals += 1;
      return refusals === 2 || refusals === 3;
    });
    const inbox = startInbox({ db, isUnreadable: () => true, unrecordedRetryDelayMs: 50 });
    await Promise.all(["nobody 1", "nobody 2", "nobody 3"].map((name) => inbox.receive(name)));
    await inbox.idle();

    expect(inbox.handled).toEqual([]);
    expect(await getDatabase().select().from(requests)).toHaveLength(3);
  });
});
