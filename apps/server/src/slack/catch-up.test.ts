import {
  conversations,
  getSlackCursor,
  messages,
  saveSlackCursor,
  storeInboundMessage,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { describe, expect, it } from "vitest";

import { failingWhen } from "../../test/failing-database.ts";
import {
  answered,
  fakeSlack,
  teamId,
  type WrittenMessage,
  writtenInSlack,
} from "../../test/fake-slack.ts";
import type { SlackHistory } from "./catch-up.ts";

const getDatabase = useTestDatabase();
const getServerDatabase = useServerTestDatabase();

// The server comes back at noon, after a cut that began at ten.
const now = new Date("2026-12-20T12:00:00Z");
const cutAt = new Date("2026-12-20T10:00:00Z");
const at = (time: string) => `${Date.parse(time) / 1000}.000100`;
const today = (time: string) => at(`2026-12-20T${time}:00Z`);

const support = { id: "C1", isDirect: false, isShared: false };
const direct = { id: "D1", isDirect: true, isShared: false };

const slackAfterCut = (history: SlackHistory, db = getServerDatabase()) =>
  fakeSlack(db, answered("Bien reçu."), { history, now: () => now });

// The texts received, in the order they were written.
const handledTexts = async () =>
  (await getDatabase().select().from(messages).orderBy(messages.sentAt))
    .filter(({ direction }) => direction === "INBOUND")
    .map(({ bodyText }) => bodyText);

// A message of Alice to the agent that the server received before the cut.
const receivedBefore = (ts: string, thread = ts) =>
  storeInboundMessage(getServerDatabase(), {
    channel: "SLACK",
    conversationExternalId: `C1:${thread}`,
    externalId: `C1:${ts}`,
    sender: "UALICE",
    bodyText: "déjà reçu",
    raw: {},
    sentAt: new Date(Number(ts) * 1000),
  });

describe("the messages sent on Slack while the server is off", () => {
  it("reads nothing at the first connection: what was written before was not for this server", async () => {
    const written: WrittenMessage[] = [{ ts: today("11:00"), text: "<@UBOT> le panier se vide" }];
    const { history, reads } = writtenInSlack([{ channel: support, messages: written }]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect(reads).toEqual([]);
    expect(slack.handled).toEqual([]);
    expect(await getSlackCursor(getServerDatabase(), teamId)).toEqual(now);
  });

  it("handles a mention, its follow-up and a direct message, once, and answers in their threads", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const mention = today("10:30");
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: today("09:00"), text: "<@UBOT> avant la coupure" },
          { ts: mention, text: "<@UBOT> le panier se vide" },
          { ts: today("10:31"), text: "pause café ?" },
          { ts: today("10:35"), thread_ts: mention, text: "c'est urgent" },
          { ts: today("10:36"), thread_ts: mention, user: "UBOB", text: "je regarde" },
        ],
      },
      { channel: direct, messages: [{ ts: today("11:00"), text: "où en est REQ-0001 ?" }] },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();
    await slack.connect();

    expect(await handledTexts()).toEqual([
      "le panier se vide",
      "c'est urgent",
      "où en est REQ-0001 ?",
    ]);
    expect(slack.handled).toHaveLength(3);
    expect(slack.handled.every(({ trust }) => trust === "VERIFIED")).toBe(true);
    expect(slack.reactions).toHaveLength(3);
    expect(
      slack.posted.map(({ channel, threadTs }) => `${channel}:${threadTs}`).toSorted(),
    ).toEqual([`C1:${mention}`, `C1:${mention}`, `D1:${today("11:00")}`]);
  });

  it("finds a reply in a thread started long before the cut", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const recent = at("2026-12-17T09:00:00Z");
    const old = at("2026-12-01T09:00:00Z");
    await receivedBefore(old);
    await receivedBefore(at("2026-12-18T09:00:00Z"), old);
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: old, text: "<@UBOT> déjà reçu" },
          { ts: recent, text: "un fil sans KIRA" },
          { ts: today("10:40"), thread_ts: old, text: "toujours cassé" },
          { ts: today("10:41"), thread_ts: recent, text: "<@UBOT> tu peux voir ça ?" },
        ],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect((await handledTexts()).slice(2)).toEqual(["toujours cassé", "tu peux voir ça ?"]);
  });

  it("leaves out what a colleague wrote in a thread before they wrote to the agent there", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const thread = today("10:10");
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: thread, text: "<@UBOT> le panier se vide" },
          { ts: today("10:20"), thread_ts: thread, user: "UBOB", text: "je regarde" },
          { ts: today("10:30"), thread_ts: thread, user: "UBOB", text: "<@UBOT> note que ça dure" },
          { ts: today("10:40"), thread_ts: thread, user: "UBOB", text: "et sur mobile" },
        ],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();
    await slack.connect();

    expect(await handledTexts()).toEqual([
      "le panier se vide",
      "note que ça dure",
      "et sur mobile",
    ]);
  });

  it("finds a reply that Slack delivered before the message that started its thread was read", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const mention = today("10:30");
    const reply = { ts: today("11:59"), thread_ts: mention, text: "c'est urgent" };
    const written: WrittenMessage[] = [{ ts: mention, text: "<@UBOT> le panier se vide" }];
    const { history } = writtenInSlack([{ channel: support, messages: written }]);
    const isRead = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const slack = await slackAfterCut({
      ...history,
      messages: async (channel, since) => {
        const found = await history.messages(channel, since);
        isRead.resolve();
        await goOn.promise;
        return found;
      },
    });

    // The person goes on while the channel is being read: nothing tells yet that it is for the agent.
    const reading = slack.connect();
    await isRead.promise;
    written.push(reply);
    const delivered = slack.deliver("message", reply);
    await expect.poll(slack.acknowledged).toBe(1);
    expect(await handledTexts()).toEqual([]);
    goOn.resolve();
    await Promise.all([reading, delivered]);

    expect(await handledTexts()).toEqual(["le panier se vide", "c'est urgent"]);
  });

  it("does not verify a sender in a channel shared with another organization", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      {
        channel: { ...support, isShared: true },
        messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect(slack.handled.map(({ trust }) => trust)).toEqual(["UNVERIFIED"]);
  });

  it("reads the channels it knows when the app has no right to list them, and says it once", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    await receivedBefore(today("09:00"));
    const { history } = writtenInSlack([
      { channel: support, messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }] },
      { channel: direct, messages: [{ ts: today("10:30"), text: "bonjour" }] },
    ]);
    const slack = await slackAfterCut({ ...history, channels: () => Promise.resolve(undefined) });

    await slack.connect();
    await slack.connect();

    expect(await handledTexts()).toEqual(["déjà reçu", "bonjour"]);
    // Nothing tells whether another organization is in the channel.
    expect(slack.handled.at(-1)?.trust).toBe("UNVERIFIED");
    expect(slack.logged.filter((line) => line.includes("cannot list its channels"))).toHaveLength(
      1,
    );
  });

  it("goes on with the other channels when one is gone, and tries again after another failure", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      { channel: { ...support, id: "C0" }, messages: [] },
      { channel: support, messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }] },
      { channel: direct, messages: [{ ts: today("10:40"), text: "et ici" }] },
    ]);
    let failures = 0;
    const slack = await slackAfterCut({
      ...history,
      messages: (channel, since) => {
        if (channel === "C0") {
          const error = Object.assign(new Error("An API error occurred"), {
            code: "slack_webapi_platform_error",
            data: { ok: false, error: "not_in_channel" },
          });
          return Promise.reject(error);
        }
        if (channel === "C1" && failures < 2) {
          failures += 1;
          return Promise.reject(new Error("fetch failed"));
        }
        return history.messages(channel, since);
      },
    });

    await slack.connect();

    expect(failures).toBe(2);
    expect(await handledTexts()).toEqual(["bonjour", "et ici"]);
    expect(await getSlackCursor(getServerDatabase(), teamId)).toEqual(
      new Date("2026-12-20T11:55:00Z"),
    );
  });

  it("keeps its place until the database has everything", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      { channel: support, messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }] },
    ]);
    let refusals = 0;
    const db = failingWhen(getServerDatabase(), "transaction", () => {
      refusals += 1;
      return refusals <= 2;
    });
    const slack = await slackAfterCut(history, db);

    await slack.connect();

    expect(refusals).toBeGreaterThan(2);
    expect(await handledTexts()).toEqual(["bonjour"]);
    expect(slack.handled).toHaveLength(1);
  });

  it("does not look for the messages sent more than 30 days ago, and says so", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, new Date("2026-10-01T10:00:00Z"));
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: at("2026-11-10T10:00:00Z"), text: "<@UBOT> trop vieux" },
          { ts: at("2026-12-10T10:00:00Z"), text: "<@UBOT> bonjour" },
        ],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect(await handledTexts()).toEqual(["bonjour"]);
    expect(slack.logged.some((line) => line.includes("more than 30 days ago"))).toBe(true);
    expect(await getDatabase().select().from(conversations)).toHaveLength(1);
  });
});
