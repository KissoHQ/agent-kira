import {
  conversations,
  getSlackCursor,
  messages,
  requests,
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

const support = { id: "C1", isDirect: false, isInternal: true };
// Slack does not say that a direct conversation is internal.
const direct = { id: "D1", isDirect: true, isInternal: false };

// An error as @slack/web-api throws it when Slack refuses a call.
const refusal = (error: string) =>
  Object.assign(new Error(`An API error occurred: ${error}`), {
    code: "slack_webapi_platform_error",
    data: { ok: false, error },
  });

// A list that Slack does not give.
// oxlint-disable-next-line require-yield
async function* failing(reason: Error): AsyncGenerator<unknown[]> {
  await Promise.resolve();
  throw reason;
}

const slackAfterCut = (history: SlackHistory, db = getServerDatabase()) =>
  fakeSlack(db, answered("Bien reçu."), { history, now: () => now });

// The texts received, in the order they were written.
const handledTexts = async () =>
  (await getDatabase().select().from(messages).orderBy(messages.sentAt))
    .filter(({ direction }) => direction === "INBOUND")
    .map(({ bodyText }) => bodyText);

// The texts given to the agent, in the order it got them.
async function inOrderHandled(handled: { messageId: string }[]): Promise<(string | undefined)[]> {
  const stored = await getDatabase().select().from(messages);
  return handled.map(({ messageId }) => stored.find(({ id }) => id === messageId)?.bodyText);
}

// A message of Alice to the agent that the server received before the cut.
const receivedBefore = (ts: string, thread = ts, raw = {}) =>
  storeInboundMessage(getServerDatabase(), {
    channel: "SLACK",
    conversationExternalId: `C1:${thread}`,
    externalId: `C1:${ts}`,
    sender: "UALICE",
    bodyText: "déjà reçu",
    raw,
    sentAt: new Date(Number(ts) * 1000),
  });

// Paul wrote first, in the channel that is read last, and Anna answered in a thread meanwhile.
const severalChannels = () => {
  const thread = at("2026-12-18T09:00:00Z");
  return writtenInSlack([
    { channel: support, messages: [{ ts: today("11:00"), text: "<@UBOT> troisième" }] },
    {
      channel: { ...support, id: "C2" },
      messages: [
        { ts: thread, text: "un fil sans KIRA" },
        { ts: today("10:45"), thread_ts: thread, user: "UANNA", text: "<@UBOT> deuxième" },
        { ts: today("10:30"), user: "UPAUL", text: "<@UBOT> premier" },
      ],
    },
  ]);
};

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

  it("leaves to the team what was written before Slack was plugged in again", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: today("10:30"), text: "<@UBOT> pendant le débranchement" },
          { ts: today("11:30"), text: "<@UBOT> après" },
        ],
      },
    ]);
    const slack = await fakeSlack(getServerDatabase(), answered("Bien reçu."), {
      history,
      now: () => now,
      answersSince: new Date("2026-12-20T11:00:00Z"),
    });

    await slack.connect();

    expect(await handledTexts()).toEqual(["après"]);
  });

  it("handles a mention, its follow-up and a direct message, once, and answers in their threads", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    await receivedBefore(today("09:00"), undefined, { user_team: teamId });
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

    expect((await handledTexts()).slice(1)).toEqual([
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
      messages: async function* messagesOf(channel, since) {
        const found = history.messages(channel, since);
        isRead.resolve();
        await goOn.promise;
        yield* found;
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

  it("verifies a sender elsewhere only when an event already showed their workspace", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    // Alice is known as a member, Bob as a person of another organization, Carl not at all.
    await receivedBefore(today("09:00"), undefined, { user_team: teamId });
    await storeInboundMessage(getServerDatabase(), {
      channel: "SLACK",
      conversationExternalId: "C2:1",
      externalId: "C2:1",
      sender: "UBOB",
      bodyText: "déjà reçu",
      raw: { user_team: "T2", team: teamId },
      sentAt: cutAt,
    });
    const from = (user: string, time: string) => ({
      ts: today(time),
      user,
      // The team Slack can add to a message read again, which it does not document.
      team: teamId,
      text: `<@UBOT> ici ${user}`,
    });
    const { history } = writtenInSlack([
      {
        channel: { ...support, id: "C2", isInternal: false },
        messages: [from("UALICE", "10:30"), from("UBOB", "10:31"), from("UCARL", "10:32")],
      },
      { channel: direct, messages: [from("UALICE", "10:33"), from("UCARL", "10:34")] },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    const trustOf = new Map(slack.handled.map(({ messageId, trust }) => [messageId, trust]));
    const found = await getDatabase().select().from(messages).orderBy(messages.sentAt);
    expect(
      found.flatMap(({ id, bodyText }) => (trustOf.has(id) ? [[bodyText, trustOf.get(id)]] : [])),
    ).toEqual([
      ["ici UALICE", "VERIFIED"],
      ["ici UBOB", "UNVERIFIED"],
      ["ici UCARL", "UNVERIFIED"],
      ["ici UALICE", "VERIFIED"],
      ["ici UCARL", "UNVERIFIED"],
    ]);
  });

  it("verifies someone who writes for the first time as Slack knows their workspace", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack(
      [
        {
          channel: direct,
          messages: [
            { ts: today("10:30"), user: "UANNA", text: "une collègue" },
            { ts: today("10:31"), user: "UBOB", text: "un autre espace" },
            { ts: today("10:32"), user: "UCARL", text: "un inconnu" },
          ],
        },
      ],
      undefined,
      { UANNA: teamId, UBOB: "T2" },
    );
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect(await inOrderHandled(slack.handled)).toEqual([
      "une collègue",
      "un autre espace",
      "un inconnu",
    ]);
    expect(slack.handled.map(({ trust }) => trust)).toEqual([
      "VERIFIED",
      "UNVERIFIED",
      "UNVERIFIED",
    ]);
  });

  it("asks again who wrote when Slack does not answer, and loses no message", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      {
        channel: direct,
        messages: [
          { ts: today("10:30"), user: "UANNA", text: "premier" },
          { ts: today("10:31"), user: "UPAUL", text: "second" },
        ],
      },
    ]);
    const asked: string[] = [];
    const slack = await slackAfterCut({
      ...history,
      teamOf: (user) => {
        asked.push(user);
        // Slack fails once, for the second person.
        return asked.length === 2 ? Promise.reject(new Error("HTTP 503")) : Promise.resolve(teamId);
      },
    });

    await slack.connect();

    expect(asked.lastIndexOf("UPAUL")).toBeGreaterThan(1);
    expect(await inOrderHandled(slack.handled)).toEqual(["premier", "second"]);
    expect(slack.handled.map(({ trust }) => trust)).toEqual(["VERIFIED", "VERIFIED"]);
    expect(slack.failures).toHaveLength(1);
  });

  it("lets the other channels go on while Slack does not tell who wrote in one", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history, reads } = writtenInSlack([
      {
        channel: direct,
        messages: [
          { ts: today("10:30"), user: "UANNA", text: "premier" },
          { ts: today("10:31"), user: "UPAUL", text: "deuxième" },
        ],
      },
      { channel: support, messages: [{ ts: today("10:32"), text: "<@UBOT> ailleurs" }] },
    ]);
    let isDown = true;
    const slack = await slackAfterCut({
      ...history,
      teamOf: () => {
        const answer = isDown
          ? Promise.reject(new Error("HTTP 503"))
          : Promise.resolve<string>(teamId);
        isDown = false;
        return answer;
      },
    });

    await slack.connect();

    expect(await inOrderHandled(slack.handled)).toEqual(["ailleurs", "premier", "deuxième"]);
    expect(slack.failures).toEqual([new Error("Slack channels not read: D1: HTTP 503")]);
    // Its channel, then its threads.
    expect(reads.filter((read) => read === "C1")).toHaveLength(2);
  });

  it("leaves unverified the people Slack refuses to tell about, and says when a right is missing", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      {
        channel: direct,
        messages: ["access_denied", "missing_scope", "missing_scope"].map((user, index) => ({
          ts: today(`10:3${index}`),
          user: `${user}${index}`,
          text: `message ${index}`,
        })),
      },
    ]);
    const slack = await slackAfterCut({
      ...history,
      teamOf: (user) => Promise.reject(refusal(user.slice(0, -1))),
    });

    await slack.connect();

    expect(slack.handled.map(({ trust }) => trust)).toEqual([
      "UNVERIFIED",
      "UNVERIFIED",
      "UNVERIFIED",
    ]);
    expect(slack.failures).toEqual([]);
    expect(slack.logged.filter((line) => line.includes("workspace of a person"))).toHaveLength(1);
  });

  it("does not ask Slack about the people who do not write to the agent", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const thread = today("10:30");
    const { history } = writtenInSlack([
      {
        channel: { ...support, isInternal: false },
        messages: [
          { ts: thread, user: "UANNA", text: "sans KIRA" },
          { ts: today("10:31"), thread_ts: thread, user: "UPAUL", text: "moi non plus" },
          { ts: today("10:32"), thread_ts: thread, user: "UBOB", text: "<@UBOT> et toi ?" },
          { ts: today("10:33"), thread_ts: thread, user: "UBOB", text: "alors ?" },
        ],
      },
    ]);
    const asked: string[] = [];
    const slack = await slackAfterCut({
      ...history,
      teamOf: (user) => {
        asked.push(user);
        return Promise.resolve(teamId);
      },
    });

    await slack.connect();

    expect(asked).toEqual(["UBOB"]);
    expect(await inOrderHandled(slack.handled)).toEqual(["et toi ?", "alors ?"]);
  });

  it("finds what a new cut made miss elsewhere while a channel still fails", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const elsewhere: WrittenMessage[] = [{ ts: today("10:30"), text: "<@UBOT> avant" }];
    const { history } = writtenInSlack([
      { channel: support, messages: [] },
      { channel: { ...support, id: "C2" }, messages: elsewhere },
    ]);
    let attempts = 0;
    const slack = await slackAfterCut({
      ...history,
      messages: (channel, since) => {
        if (channel !== "C1") {
          return history.messages(channel, since);
        }
        attempts += 1;
        if (attempts === 3) {
          // The connection is lost, and opens again.
          elsewhere.push({ ts: today("11:30"), text: "<@UBOT> pendant" });
          void slack.connect();
        }
        return attempts < 6 ? failing(new Error("fetch failed")) : history.messages(channel, since);
      },
    });

    await slack.connect();

    expect(await handledTexts()).toEqual(["avant", "pendant"]);
    expect(attempts).toBeGreaterThanOrEqual(6);
  });

  it("keeps of a message read again only what the agent needs", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const text = "<@UBOT> bonjour";
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [{ ts: today("10:30"), text, reactions: [{ name: "eyes", users: ["UBOB"] }] }],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    const [message] = await getDatabase().select().from(messages);
    expect(message?.raw).toEqual({
      type: "message",
      user: "UALICE",
      text,
      ts: today("10:30"),
      channel: "C1",
      user_team: teamId,
      is_read_again: true,
    });
  });

  it("reads an old thread while its request is open, even beyond what it reads of the channel", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const start = Date.parse("2026-12-10T10:00:00Z") / 1000;
    // One page more than what is read of a channel.
    const chat = Array.from({ length: 51 }, (_, index) => ({
      ts: `${start + index}.000100`,
      text: "pause café ?",
    }));
    const dormant = { open: at("2026-10-01T09:00:00Z"), closed: at("2026-10-02T09:00:00Z") };
    const beforeTheChat = at("2026-12-05T09:00:00Z");
    await receivedBefore(dormant.open);
    const [request] = await getDatabase()
      .insert(requests)
      .values({ title: "Panier", type: "BUG", sourceChannel: "SLACK" })
      .returning({ id: requests.id });
    await getDatabase()
      .update(messages)
      .set({ requestId: request?.id ?? null });
    // These have no open request.
    await receivedBefore(dormant.closed);
    await receivedBefore(beforeTheChat);
    const { history, reads } = writtenInSlack(
      [
        {
          channel: support,
          messages: [
            { ts: today("10:40"), thread_ts: dormant.open, text: "et là ?" },
            { ts: today("10:41"), thread_ts: beforeTheChat, text: "toujours cassé" },
            ...chat,
          ],
        },
      ],
      1,
    );
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect((await handledTexts()).slice(3)).toEqual(["et là ?", "toujours cassé"]);
    expect(reads).not.toContain(`C1:${dormant.closed}`);
  });

  it("handles what was written first before the rest, whatever its channel", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const slack = await slackAfterCut(severalChannels().history);

    await slack.connect();

    expect(await inOrderHandled(slack.handled)).toEqual(["premier", "deuxième", "troisième"]);
  });

  it("does not make the new messages wait for a long search in the threads", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history, reads } = severalChannels();
    const slack = await fakeSlack(getServerDatabase(), answered("Bien reçu."), {
      history,
      now: () => now,
      holdMs: 0,
    });

    await slack.connect();

    // The new messages of every channel are read before the threads.
    expect(reads.slice(0, 2)).toEqual(["C1", "C2"]);
    expect(await inOrderHandled(slack.handled)).toEqual(["troisième", "premier", "deuxième"]);
  });

  it("finds a mention in a very old thread, and in a group", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const lastYear = at("2025-11-03T09:00:00Z");
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: lastYear, text: "un fil sans KIRA" },
          { ts: today("10:40"), thread_ts: lastYear, text: "<@UBOT> tu peux voir ça ?" },
        ],
      },
      {
        channel: { id: "G1", isDirect: false, isInternal: true },
        messages: [
          { ts: today("10:50"), text: "on mange où ?" },
          { ts: today("10:51"), text: "<@UBOT> et le panier ?" },
        ],
      },
    ]);
    const slack = await slackAfterCut(history);

    await slack.connect();

    expect(await handledTexts()).toEqual(["tu peux voir ça ?", "et le panier ?"]);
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
    const { history, reads } = writtenInSlack([
      { channel: { ...support, id: "C0" }, messages: [] },
      { channel: support, messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }] },
      { channel: direct, messages: [{ ts: today("10:40"), text: "et ici" }] },
    ]);
    let failures = 0;
    const slack = await slackAfterCut({
      ...history,
      messages: (channel, since) => {
        if (channel === "C0") {
          return failing(refusal("not_in_channel"));
        }
        if (channel === "C1" && failures < 2) {
          failures += 1;
          return failing(new Error("fetch failed"));
        }
        return history.messages(channel, since);
      },
    });

    await slack.connect();

    expect(failures).toBe(2);
    expect(slack.failures).toEqual([new Error("Slack channels not read: C1: fetch failed")]);
    // What was read is not read again.
    expect(reads.filter((read) => read === "D1")).toHaveLength(2);
    expect(slack.logged.filter((line) => line.includes("read C0"))).toEqual([
      expect.stringContaining("not_in_channel"),
    ]);
    expect(await handledTexts()).toEqual(["bonjour", "et ici"]);
    expect(await getSlackCursor(getServerDatabase(), teamId)).toEqual(
      new Date("2026-12-20T11:55:00Z"),
    );
  });

  it("goes on with the next thread when one is gone", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const [gone, kept] = [today("09:10"), today("09:00")];
    await receivedBefore(gone);
    await receivedBefore(kept);
    const { history } = writtenInSlack([
      {
        channel: support,
        messages: [
          { ts: kept, text: "<@UBOT> déjà reçu" },
          { ts: gone, text: "<@UBOT> déjà reçu" },
          { ts: today("10:40"), thread_ts: gone, text: "perdu" },
          { ts: today("10:41"), thread_ts: kept, text: "toujours cassé" },
        ],
      },
    ]);
    const slack = await slackAfterCut({
      ...history,
      replies: (channel, thread, since) =>
        thread === gone
          ? failing(refusal("thread_not_found"))
          : history.replies(channel, thread, since),
    });

    await slack.connect();

    expect((await handledTexts()).slice(2)).toEqual(["toujours cassé"]);
    expect(slack.failures).toEqual([]);
  });

  it("keeps its place when the server stops while it reads", async () => {
    await saveSlackCursor(getServerDatabase(), teamId, cutAt);
    const { history } = writtenInSlack([
      { channel: support, messages: [{ ts: today("10:30"), text: "<@UBOT> bonjour" }] },
    ]);
    const isRead = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const slack = await slackAfterCut({
      ...history,
      messages: async function* messagesOf(channel, since) {
        isRead.resolve();
        await goOn.promise;
        yield* history.messages(channel, since);
      },
    });

    const reading = slack.connect();
    await isRead.promise;
    const stopping = slack.stop();
    goOn.resolve();
    await Promise.all([reading, stopping]);

    expect(await handledTexts()).toEqual([]);
    expect(await getSlackCursor(getServerDatabase(), teamId)).toEqual(cutAt);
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
