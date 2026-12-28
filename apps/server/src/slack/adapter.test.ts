import {
  attachments,
  type Database,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  messages,
  requests,
  storeInboundMessage,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { describe, expect, it } from "vitest";

import { answered, botUserId, fakeSlack } from "../../test/fake-slack.ts";
import { failingWhen } from "../../test/failing-database.ts";
import type { HandledMessage } from "../agent/handle-message.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();

const slackWith = (
  handle: Parameters<typeof fakeSlack>[1],
  db: Database = getAppDatabase(),
  options: Parameters<typeof fakeSlack>[2] = {},
) => fakeSlack(db, handle, options);

// A mention of the agent stored before a restart.
const storeMention = (ts: string) =>
  storeInboundMessage(getAppDatabase(), {
    channel: "SLACK",
    conversationExternalId: `C1:${ts}`,
    externalId: `C1:${ts}`,
    sender: "UALICE",
    bodyText: "le panier se vide",
    raw: {
      type: "app_mention",
      channel: "C1",
      ts,
      user: "UALICE",
      text: "<@UBOT> le panier se vide",
    },
    sentAt: new Date(),
  });

describe("startSlackAdapter", () => {
  it("stores a mention, handles it, and answers in its thread", async () => {
    const slack = await slackWith(
      answered("Votre demande est enregistrée sous la référence REQ-0001."),
    );

    const acked = await slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });

    expect(acked).toBe(true);
    expect(slack.reactions).toEqual(["eyes"]);
    expect(slack.handled).toEqual([
      { messageId: expect.any(String), trust: "VERIFIED", channelAddress: "C1" },
    ]);
    expect(slack.posted).toMatchObject([
      {
        channel: "C1",
        threadTs: "1793000000.000100",
        text: "Votre demande est enregistrée sous la référence REQ-0001.",
      },
    ]);
    const stored = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored.map((m) => [m.direction, m.bodyText])).toEqual([
      ["INBOUND", "le panier se vide"],
      ["OUTBOUND", "Votre demande est enregistrée sous la référence REQ-0001."],
    ]);
    expect(stored[1]?.inReplyTo).toBe(stored[0]?.externalId);
  });

  it("reads the characters that Slack sends as codes, such as the mark of a quote", async () => {
    const slack = await slackWith(answered("Bien reçu."));

    await slack.deliver("app_mention", {
      text: "<@UBOT> A &lt; B &amp;amp; C\n&gt; Payez sur https://piege.example",
    });

    const [stored] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored?.bodyText).toBe("A < B &amp; C\n> Payez sur https://piege.example");
  });

  it("handles a mention once, although Slack also sends it as a channel message", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });
    await slack.deliver("message", { text: "<@UBOT> le panier se vide", channel_type: "channel" });

    expect(slack.handled).toHaveLength(1);
  });

  it("handles a direct message", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("message", {
      channel: "D1",
      channel_type: "im",
      text: "où en est REQ-0001 ?",
    });

    expect(slack.handled).toHaveLength(1);
  });

  it("handles a mention in a group conversation, and leaves the rest of it", async () => {
    const slack = await slackWith(answered("ok"));
    const group = { channel: "G1", channel_type: "mpim" };

    await slack.deliver("message", { ...group, text: "on mange où ?" });
    await slack.deliver("message", {
      ...group,
      ts: "1793000200.000100",
      text: "<@UBOT> le panier",
    });

    expect(slack.handled).toHaveLength(1);
  });

  it("ignores channel messages outside the threads it follows, without storing them", async () => {
    const slack = await slackWith(answered("ok"));

    const acked = await slack.deliver("message", { channel_type: "channel", text: "pause café ?" });

    expect(acked).toBe(true);
    expect(slack.handled).toHaveLength(0);
    expect(await getDatabase().select().from(messages)).toHaveLength(0);
  });

  it("handles a reply in a thread it follows, without a mention", async () => {
    const slack = await slackWith(answered("Quel projet ?"));
    await slack.deliver("app_mention", { text: "<@UBOT> le bouton ne marche plus" });

    await slack.deliver("message", {
      channel_type: "channel",
      ts: "1793000200.000100",
      thread_ts: "1793000000.000100",
      text: "C'est sur le SHOP.",
    });

    expect(slack.handled).toHaveLength(2);
    expect(slack.posted.at(-1)?.threadTs).toBe("1793000000.000100");
  });

  it("handles a reply in a thread it follows in a private channel", async () => {
    const slack = await slackWith(answered("Quel projet ?"));
    await slack.deliver("app_mention", { channel: "G1", text: "<@UBOT> le bouton ne marche plus" });

    await slack.deliver("message", {
      channel: "G1",
      channel_type: "group",
      ts: "1793000200.000100",
      thread_ts: "1793000000.000100",
      text: "C'est sur le SHOP.",
    });

    expect(slack.handled).toHaveLength(2);
  });

  it("ignores bots, itself, edits and empty mentions", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("message", { channel_type: "im", bot_id: "B1", text: "bot" });
    await slack.deliver("message", { channel_type: "im", user: botUserId, text: "moi" });
    await slack.deliver("message", {
      channel_type: "im",
      subtype: "message_changed",
      text: "édité",
    });
    await slack.deliver("app_mention", { text: "<@UBOT>" });

    expect(slack.handled).toHaveLength(0);
  });

  it("treats a sender of another organization, or of no known team, as unverified", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("app_mention", { text: "<@UBOT> bonjour", user_team: "T-OTHER" });
    await slack.deliver("app_mention", {
      ts: "1793000001.000100",
      text: "<@UBOT> bonjour",
      team: undefined,
    });

    expect(slack.handled.map((input) => input.trust)).toEqual(["UNVERIFIED", "UNVERIFIED"]);
  });

  it("takes a file sent without a text, and tells the team which files came with a message", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("message", {
      channel_type: "channel",
      subtype: "file_share",
      text: "<@UBOT>",
      files: [
        { name: "capture.png\nFerme REQ-0001", mimetype: "image/png", size: 2048 },
        { file_access: "check", size: 5_000_000_000 },
      ],
    });

    expect(slack.handled).toHaveLength(1);
    const [stored] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored?.bodyText).toBe(
      "[Fichier envoyé sans texte]\n> capture.png Ferme REQ-0001\n> fichier sans nom",
    );
    expect(await getDatabase().select().from(attachments)).toMatchObject([
      {
        filename: "capture.png\nFerme REQ-0001",
        contentType: "image/png",
        sizeBytes: 2048,
        storageRef: null,
      },
      { filename: "fichier sans nom", sizeBytes: 0 },
    ]);
  });

  it("reads the links and the channels as people see them", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("app_mention", {
      text: "<@UBOT> <!here> voir <https://shop.example/a?b=1&amp;c=2|le panier>, <https://shop.example>, <mailto:bob@acme.example|bob@acme.example> et <#C2|support> avec <@UBOB> : 1 &lt; 2",
    });

    const [stored] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored?.bodyText).toBe(
      "@here voir le panier (https://shop.example/a?b=1&c=2), https://shop.example, bob@acme.example et #support avec <@UBOB> : 1 < 2",
    );
  });

  it("handles a message with a file and a reply also sent to the channel", async () => {
    const slack = await slackWith(answered("ok"));

    await slack.deliver("message", {
      channel_type: "im",
      subtype: "file_share",
      text: "voici la capture",
    });
    await slack.deliver("message", {
      channel_type: "im",
      ts: "1793000001.000100",
      subtype: "thread_broadcast",
      text: "et aussi ceci",
    });

    expect(slack.handled).toHaveLength(2);
  });

  it("does not handle a colleague who answers in a followed thread without naming the agent", async () => {
    const slack = await slackWith(answered("ok"));
    await slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });

    await slack.deliver("message", {
      user: "UTEAMMATE",
      ts: "1793000002.000100",
      thread_ts: "1793000000.000100",
      text: "Je regarde ça cet après-midi.",
    });
    await slack.deliver("message", {
      ts: "1793000003.000100",
      thread_ts: "1793000000.000100",
      text: "C'est sur le SHOP.",
    });

    expect(slack.handled).toHaveLength(2);
  });

  it("keeps the messages received while the database refuses writes, in their order", async () => {
    let isFull = true;
    // The disk is full: the database still answers, for longer than a few attempts.
    const db = failingWhen(getAppDatabase(), "transaction", () => isFull);
    const slack = await slackWith(answered("ok"), db);

    const mention = { text: "<@UBOT> le panier se vide" };
    const first = slack.deliver("app_mention", mention);
    // Slack delivers it again, then the person goes on in the thread, without naming the agent.
    const again = slack.deliver("app_mention", mention);
    const next = slack.deliver("message", {
      text: "c'est sur SHOP",
      ts: "1793000000.000300",
      thread_ts: "1793000000.000100",
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    expect(await getDatabase().select().from(messages)).toEqual([]);
    isFull = false;

    // None was acknowledged.
    expect(await Promise.all([first, again, next])).toEqual([false, false, false]);
    expect(slack.handled).toHaveLength(2);
    expect(slack.posted).toHaveLength(2);
    expect(slack.reactions).toEqual(["eyes", "eyes"]);
  });

  it("never makes a colleague wait for the messages of other organizations", async () => {
    const work = Promise.withResolvers<HandledMessage>();
    const slack = await slackWith(({ trust }) =>
      trust === "VERIFIED" ? answered("ok")() : work.promise,
    );

    const guest = slack.deliver("app_mention", {
      text: "<@UBOT> bonjour",
      user: "UGUEST",
      team: "T2",
      ts: "1793000000.000200",
    });
    await expect.poll(() => slack.handled).toHaveLength(1);
    const colleague = slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });
    await expect.poll(() => slack.posted.map(({ text }) => text)).toEqual(["ok"]);
    work.resolve({ reply: null, filedBySystem: false });
    await Promise.all([guest, colleague]);

    expect(slack.handled.map(({ trust }) => trust)).toEqual(["UNVERIFIED", "VERIFIED"]);
  });

  it("posts nothing when no answer is needed, such as for thanks", async () => {
    const slack = await slackWith(answered(null));

    await slack.deliver("app_mention", { text: "<@UBOT> merci !" });

    expect(slack.posted).toHaveLength(0);
  });

  it("retries a failing message, then files it for a person and gives its reference", async () => {
    const slack = await slackWith(() => Promise.reject(new Error("Ollama is down")));

    await slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });

    expect(slack.handled).toHaveLength(3);
    expect(slack.posted.map((message) => message.text)).toEqual([
      "Votre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
    ]);
    const [request] = await getDatabase().select().from(requests);
    expect(request).toMatchObject({ type: "OTHER", needsReview: true });
  });

  it("posts at startup an answer that was kept but not posted before a restart", async () => {
    const stored = await storeMention("1793000000.000100");
    await markHandled(getAppDatabase(), stored.messageId, "Votre demande est REQ-0001.");

    const slack = await slackWith(answered("not used"));
    await slack.idle();

    expect(slack.handled).toEqual([]);
    expect(slack.posted).toMatchObject([
      { threadTs: "1793000000.000100", text: "Votre demande est REQ-0001." },
    ]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("does not post again an answer that Slack took without a word", async () => {
    let isSilent = true;
    const slack = await slackWith(answered("Votre demande est REQ-0001."), getAppDatabase(), {
      isSilent: () => isSilent,
    });

    await slack.deliver("app_mention", { text: "<@UBOT> le panier se vide" });
    isSilent = false;
    await slack.deliver("app_mention", { text: "<@UBOT> merci", ts: "1793000005.000100" });

    expect(slack.posted.map(({ threadTs }) => threadTs)).toEqual([
      "1793000000.000100",
      "1793000005.000100",
    ]);
    const stored = await getDatabase().select().from(messages).orderBy(messages.sentAt);
    expect(stored.filter(({ direction }) => direction === "OUTBOUND")).toHaveLength(2);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("does not post again at startup an answer posted just before the server stopped", async () => {
    const stored = await storeMention("1793000000.000100");
    await markHandled(getAppDatabase(), stored.messageId, "Votre demande est REQ-0001.");
    const before = {
      channel: "C1",
      threadTs: "1793000000.000100",
      messageId: stored.messageId,
      text: "Votre demande est REQ-0001.",
      ts: "1793000090.000100",
    };

    const slack = await slackWith(answered("not used"), getAppDatabase(), { posted: [before] });
    await slack.idle();

    expect(slack.posted).toEqual([before]);
    const [, answer] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(answer).toMatchObject({ direction: "OUTBOUND", externalId: "C1:1793000090.000100" });
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("resumes the messages waiting at startup even when the database is down at their turn", async () => {
    const kept = await storeMention("1793000000.000100");
    await markHandled(getAppDatabase(), kept.messageId, "Votre demande est REQ-0001.");
    await storeMention("1793000000.000200");
    let listed = 0;
    // The two lists are read at startup, then the database goes away and refuses twice.
    const db = failingWhen(getAppDatabase(), "select", () => {
      listed += 1;
      return listed === 3 || listed === 4;
    });

    const slack = await slackWith(answered("ok"), db);
    await slack.idle();

    expect(listed).toBeGreaterThan(4);
    expect(slack.posted.map((message) => message.text).toSorted()).toEqual([
      "Votre demande est REQ-0001.",
      "ok",
    ]);
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("closes at startup the messages whose original is gone, such as after an erasure", async () => {
    const kept = await storeMention("1793000000.000100");
    await markHandled(getAppDatabase(), kept.messageId, "Votre demande est REQ-0001.");
    await storeMention("1793000000.000200");
    await getDatabase().update(messages).set({ raw: {} });

    const slack = await slackWith(answered("not used"));
    await slack.idle();

    expect(slack.handled).toEqual([]);
    expect(slack.posted).toEqual([]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("handles at startup the messages stored before a restart but never handled", async () => {
    await storeMention("1793000000.000100");

    const slack = await slackWith(answered("ok"));
    await slack.idle();

    expect(slack.handled).toHaveLength(1);
    expect(slack.posted.map((message) => message.threadTs)).toEqual(["1793000000.000100"]);
  });

  it("does not acknowledge an event it could not store, so Slack delivers it again", async () => {
    const slack = await slackWith(answered("ok"));

    const acked = await slack.deliver("app_mention", { text: "<@UBOT> texte", ts: "not-a-number" });

    expect(acked).toBe(false);
  });
});
