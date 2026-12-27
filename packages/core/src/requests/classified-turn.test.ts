import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { alice, bruno, chloeSlackId, classified, storeMessage } from "../../test/fixtures.ts";
import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import type { ClassificationInput } from "../classification/classifier.ts";
import { events, messages, projects, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { storeOutboundMessage } from "../messages/inbox.ts";
import {
  classifyTurn,
  conversationContext,
  followedReference,
  unclassifiedTurn,
} from "./classified-turn.ts";
import { createRequest, fileUnhandledMessage } from "./commands.ts";
import { prepareTurn, type Trust, type Turn } from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function turnFor(sender: string, bodyText: string, thread: string, subject?: string) {
  const messageId = await storeMessage(getDatabase(), { sender, bodyText, thread, subject });
  return prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null });
}

describe("conversationContext", () => {
  it("is empty for the first message of a conversation", async () => {
    const turn = await turnFor(bruno, "Le portail est lent.", "first");

    expect(await conversationContext(getAppDatabase(), turn)).toBe("");
  });

  it("gives the earlier messages, oldest first, and the request they are linked to", async () => {
    const first = await turnFor(bruno, "Le portail est lent.", "thread");
    await createRequest(getAppDatabase(), classified(first, { title: "Portail lent" }), {});
    const reply = await turnFor(bruno, "Toujours lent ce matin.", "thread");

    expect(await conversationContext(getAppDatabase(), reply)).toBe(
      "Sender: Le portail est lent.\nThis conversation is linked to request REQ-0001: Portail lent (status NEW).",
    );
  });

  it("does not reveal a linked request the sender cannot reach", async () => {
    const first = await turnFor(alice, "Le panier se vide.", "shared");
    await createRequest(getAppDatabase(), classified(first), {});
    const other = await turnFor(bruno, "Chez nous aussi.", "shared");

    expect(await conversationContext(getAppDatabase(), other)).toBe("");
  });
});

const inCopiedThread = (sender: string, bodyText: string) =>
  storeMessage(getDatabase(), { channel: "EMAIL", sender, bodyText, thread: "copied" });

const turnOf = (messageId: string, trust: Trust = "VERIFIED") =>
  prepareTurn(getAppDatabase(), { messageId, trust, channelAddress: null });

async function answer(messageId: string, bodyText: string) {
  const [asked] = await getDatabase().select().from(messages).where(eq(messages.id, messageId));
  await storeOutboundMessage(getDatabase(), {
    channel: "EMAIL",
    conversationExternalId: "copied",
    externalId: `answer to ${messageId}`,
    sender: "agent",
    bodyText,
    raw: {},
    sentAt: new Date((asked?.sentAt.getTime() ?? 0) + 1),
    inReplyTo: asked?.externalId ?? "",
  });
}

describe("conversationContext by email", () => {
  it("gives someone who joins the thread of a colleague only what they know of it", async () => {
    const ofAlice = await inCopiedThread(alice, "Mon code client est 1234.");
    await turnOf(ofAlice);
    await answer(ofAlice, "Bonjour Alice, c'est noté.");
    const ofBruno = await inCopiedThread(bruno, "Chez nous aussi.");
    await turnOf(ofBruno);
    await answer(ofBruno, "Bonjour Bruno, c'est noté.");

    const next = await turnOf(await inCopiedThread(bruno, "Et maintenant ?"));
    // Someone who only writes under the name of Alice.
    const forged = await turnOf(await inCopiedThread(alice, "Et moi ?"), "UNVERIFIED");

    expect(await conversationContext(getAppDatabase(), next)).toBe(
      "Sender: Chez nous aussi.\nAgent: Bonjour Bruno, c'est noté.",
    );
    expect(await conversationContext(getAppDatabase(), forged)).toBe("");
  });
});

describe("unclassifiedTurn", () => {
  it("files a message whose title is cut inside an emoji", async () => {
    const turn = await turnFor(bruno, "Bonjour", "emoji", `${"a".repeat(79)}😀 et la suite`);

    await fileUnhandledMessage(getAppDatabase(), await unclassifiedTurn(getAppDatabase(), turn));

    const [request] = await getDatabase().select().from(requests);
    expect(request?.title).toBe(`${"a".repeat(76)} […]`);
  });

  it("stores in the history a text cut in the middle of an emoji", async () => {
    const turn = await turnFor(bruno, "Bonjour", "emoji");
    const half = classified(turn, { title: "😀".slice(0, 1) });

    await fileUnhandledMessage(getAppDatabase(), half);

    const [created] = await getDatabase().select().from(events).where(eq(events.type, "CREATED"));
    expect(created?.data).toMatchObject({ title: "\u{FFFD}" });
  });
});

// The earlier requests that the classifier gets with this message.
const asked = async (turn: Turn) => {
  const inputs: ClassificationInput[] = [];
  await classifyTurn(getAppDatabase(), turn, {
    reviewThreshold: 0.7,
    classify: (input) => {
      inputs.push(input);
      return Promise.resolve(classified(turn).classification);
    },
  });
  return inputs[0]?.requests;
};

describe("classifyTurn", () => {
  it("classifies the subject and body of the message, with its conversation", async () => {
    await turnFor(bruno, "Le portail est lent.", "thread");
    const reply = await turnFor(bruno, "Toujours lent.", "thread", "Re: lenteur");
    const inputs: ClassificationInput[] = [];

    const turn = await classifyTurn(getAppDatabase(), reply, {
      reviewThreshold: 0.7,
      classify: (input) => {
        inputs.push(input);
        return Promise.resolve(classified(reply).classification);
      },
    });

    expect(inputs).toEqual([
      {
        text: "Re: lenteur\n\nToujours lent.",
        context: "Sender: Le portail est lent.",
        requests: [],
      },
    ]);
    expect(turn.reviewThreshold).toBe(0.7);
    expect(turn.messageText).toBe("Re: lenteur\n\nToujours lent.");
    expect(turn.classification.type).toBe("BUG");
  });

  it("gives the requests the sender made, latest first, and those of nobody else", async () => {
    const file = async (sender: string, title: string) => {
      const turn = await turnFor(sender, title, title);
      await createRequest(getAppDatabase(), classified(turn, { title }), {});
      return turn;
    };
    await file(bruno, "Portail lent");
    await file(alice, "Panier vide sur SHOP");
    const filed = await file(bruno, "Export en erreur");
    await getDatabase()
      .update(requests)
      .set({ status: "CLOSED", updatedAt: new Date(0) })
      .where(eq(requests.title, "Portail lent"));

    expect(await asked(await turnFor(bruno, "Toujours lent.", "new"))).toEqual([
      { reference: "REQ-0003", title: "Export en erreur", status: "NEW" },
      { reference: "REQ-0001", title: "Portail lent", status: "CLOSED" },
    ]);
    // Handled again after a restart: its own request is not an earlier one.
    expect(await asked(filed)).toEqual([
      { reference: "REQ-0001", title: "Portail lent", status: "CLOSED" },
    ]);
    const forged = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Et moi ?" });
    expect(await asked(await turnOf(forged, "UNVERIFIED"))).toEqual([]);
  });

  it("gives the 10 latest requests of a sender who made more", async () => {
    for (let number = 1; number <= 11; number += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, so the order is known
      const turn = await turnFor(bruno, `Page ${number} lente.`, `page-${number}`);
      // oxlint-disable-next-line no-await-in-loop
      await createRequest(getAppDatabase(), classified(turn, { title: `Page ${number}` }), {});
    }

    const given = await asked(await turnFor(bruno, "Toujours lent.", "new"));

    expect(given).toHaveLength(10);
    expect(given?.map(({ title }) => title)).not.toContain("Page 1");
  });

  it("does not give the request of a colleague, even on Slack where everyone reads it", async () => {
    const turn = await turnFor(alice, "Le panier du SHOP se vide.", "cart");
    await createRequest(getAppDatabase(), classified(turn), {});
    const messageId = await storeMessage(getDatabase(), {
      channel: "SLACK",
      sender: chloeSlackId,
      bodyText: "Le panier du SHOP se vide encore.",
    });
    const reply = await turnOf(messageId);

    expect(reply.actor).toMatchObject({ kind: "contact", reach: "PROJECTS" });
    expect(await asked(reply)).toEqual([]);
  });

  it("gives, in the widget of an application, only the requests about it", async () => {
    const file = async (title: string) => {
      const turn = await turnFor(alice, title, title);
      await createRequest(getAppDatabase(), classified(turn, { title }), {});
    };
    await file("Panier vide sur SHOP");
    await file("Contacts lents sur CRM");
    const messageId = await storeMessage(getDatabase(), {
      channel: "WIDGET",
      sender: alice,
      bodyText: "Toujours lent.",
    });
    const turn = await prepareTurn(getAppDatabase(), {
      messageId,
      trust: "VERIFIED",
      channelAddress: "SHOP",
    });

    expect((await asked(turn))?.map(({ title }) => title)).toEqual(["Panier vide sur SHOP"]);
  });

  it("leaves out the requests about another project than the one of the message", async () => {
    const file = async (text: string, project: string | null) => {
      const turn = await turnFor(alice, text, text);
      await createRequest(getAppDatabase(), classified(turn, { title: text }), {});
      const [row] = await getDatabase().select().from(projects).where(eq(projects.key, "CRM"));
      await getDatabase()
        .update(requests)
        .set({ projectId: project === "CRM" ? (row?.id ?? null) : null })
        .where(eq(requests.title, text));
    };
    await file("Contacts lents sur CRM", "CRM");
    await file("Page blanche sur SHOP", null);

    const turn = await turnFor(alice, "Toujours rien sur le SHOP.", "new");

    expect((await asked(turn))?.map(({ title }) => title)).toEqual(["Page blanche sur SHOP"]);
  });

  it("keeps the request that a follow-up continues, and not the one a new request looks like", async () => {
    const about = { reference: "REQ-0001", confidence: 0.9 };
    const duplicateOf = async (type: "FOLLOW_UP" | "BUG") => {
      const turn = await turnFor(bruno, "Toujours lent.", `thread-${type}`);
      const classification = classified(turn, { type }).classification;
      const classifiedTurn = await classifyTurn(getAppDatabase(), turn, {
        reviewThreshold: 0.8,
        classify: () => Promise.resolve({ ...classification, about }),
      });
      expect(classifiedTurn.classification).toEqual(classification);
      return classifiedTurn;
    };

    const followUp = await duplicateOf("FOLLOW_UP");
    expect(followUp.duplicate).toEqual(about);
    expect(followedReference(followUp)).toBe("REQ-0001");
    expect(followedReference({ ...followUp, reviewThreshold: 0.95 })).toBeUndefined();
    expect((await duplicateOf("BUG")).duplicate).toBeNull();
  });
});
