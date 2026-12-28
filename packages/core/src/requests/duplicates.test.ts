import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import {
  alice,
  bruno,
  chloeSlackId,
  classified,
  storeMessage,
  testEmbedder,
} from "../../test/fixtures.ts";
import type { Classification } from "../classification/classifier.ts";
import type { DuplicateJudge } from "../classification/duplicate-judge.ts";
import { events, messages, requestEmbeddings, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import type { ClassifiedTurn } from "./classified-turn.ts";
import { createRequest, fileMessageBeyondLimit } from "./commands.ts";
import { assessDuplicate, findOwnCandidates, linkSimilarRequest } from "./duplicates.ts";
import { markDuplicate } from "./review.ts";
import { reviewReasonsOf } from "./review-reasons.ts";
import { prepareTurn, type Trust } from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();
const chloe = "chloe.durand@initech.example";

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function turnFor(
  sender: string,
  text: string,
  classification: Partial<Classification> = {},
  trust: Trust = "VERIFIED",
  channel: "EMAIL" | "SLACK" = "EMAIL",
) {
  const messageId = await storeMessage(getDatabase(), { sender, channel, bodyText: text });
  const turn = await prepareTurn(getAppDatabase(), { messageId, trust, channelAddress: null });
  return classified(turn, classification, text);
}

async function file(sender: string, title: string, summary: string): Promise<string> {
  const turn = await turnFor(sender, `${title} sur le SHOP`, { title, summary });
  const result = await createRequest(getAppDatabase(), turn, { projectKey: "SHOP" });
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value.request.reference;
}

const ownReferences = async (turn: ClassifiedTurn) =>
  (await findOwnCandidates(getAppDatabase(), turn)).map((candidate) => candidate.reference);

describe("findOwnCandidates", () => {
  it("proposes the open requests of the project about the same words, most similar first", async () => {
    const cart = await file(alice, "Panier vidé après ajout d'un produit", "Le panier se vide.");
    await file(alice, "Photos floues sur mobile", "Les photos des produits sont floues.");

    const turn = await turnFor(alice, "Sur le SHOP, quand j'ajoute un article le panier se vide.", {
      title: "Le panier se vide",
      summary: "Le panier se vide à l'ajout d'un article.",
    });
    const candidates = await findOwnCandidates(getAppDatabase(), turn);

    expect(candidates[0]).toMatchObject({
      reference: cart,
      title: "Panier vidé après ajout d'un produit",
    });
  });

  it("leaves out closed requests and the request of the message itself", async () => {
    const closed = await file(alice, "Panier vidé", "Le panier se vide.");
    await getDatabase().update(requests).set({ status: "CLOSED" }).where(eq(requests.number, 1));

    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide.", { title: "Panier vidé" });
    const own = await createRequest(getAppDatabase(), turn, { projectKey: "SHOP" });

    const candidates = await findOwnCandidates(getAppDatabase(), turn);

    expect(own.ok).toBe(true);
    expect(candidates.map((c) => c.reference)).not.toContain(closed);
    expect(candidates).toEqual([]);
  });

  it("proposes a request of the sender that repeats the one of someone else", async () => {
    await file(alice, "Panier vidé", "Le panier se vide.");
    const own = await file(chloe, "Panier vidé encore", "Le panier se vide encore.");
    await getDatabase()
      .update(requests)
      .set({ duplicateOfRequestId: sql`(select id from requests where number = 1)` })
      .where(eq(requests.number, 2));

    const turn = await turnFor(chloe, "Sur le SHOP, le panier se vide.", { title: "Panier vidé" });

    expect(await ownReferences(turn)).toEqual([own]);
  });

  it("never proposes the request of someone else, on any channel", async () => {
    await file(alice, "Panier vidé", "Le panier se vide.");

    const text = "Sur le SHOP, le panier se vide.";
    const byEmail = await turnFor(chloe, text);
    const unverified = await turnFor(alice, text, {}, "UNVERIFIED");
    const onSlack = await turnFor(chloeSlackId, text, {}, "VERIFIED", "SLACK");

    expect(await ownReferences(byEmail)).toEqual([]);
    expect(await ownReferences(unverified)).toEqual([]);
    expect(await ownReferences(onSlack)).toEqual([]);
  });

  it("compares with all the requests of the sender when the project is not known", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");

    expect(await ownReferences(await turnFor(alice, "Le panier se vide."))).toEqual([cart]);
  });
});

// A judge that always names the same request, and records its calls.
function judgeNaming(reference: string | null, confidence: number) {
  const calls: unknown[] = [];
  const judge = (input: unknown) => {
    calls.push(input);
    return Promise.resolve({ reference, confidence });
  };
  return { judge, calls };
}

describe("assessDuplicate", () => {
  it("keeps the request the model names, with its confidence", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide.", { title: "Panier vidé" });
    const { judge, calls } = judgeNaming(cart, 0.9);

    const assessed = await assessDuplicate(getAppDatabase(), turn, judge);

    expect(assessed.duplicate).toEqual({ reference: cart, confidence: 0.9 });
    expect(calls).toHaveLength(1);
  });

  it("finds the open request of a follow-up when the classifier named none", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const followUp = await turnFor(alice, "Sur le SHOP, toujours vide.", { type: "FOLLOW_UP" });
    const { judge } = judgeNaming(cart, 0.9);

    const assessed = await assessDuplicate(getAppDatabase(), followUp, judge);

    expect(assessed.duplicate).toEqual({ reference: cart, confidence: 0.9 });
  });

  it("does not ask the model when the classifier named the request, for a question about the status, without candidates, or in the conversation of the request", async () => {
    await file(alice, "Panier vidé", "Le panier se vide.");
    const text = "Sur le SHOP, toujours vide.";
    const named = {
      ...(await turnFor(alice, text, { type: "FOLLOW_UP" })),
      duplicate: { reference: "REQ-0001", confidence: 0.7 },
    };
    const status = await turnFor(alice, "Où en est le SHOP ?", { type: "STATUS_REQUEST" });
    const elsewhere = await turnFor(bruno, "Le portail plante.");
    const inItsThread = await turnFor(alice, text, { type: "FOLLOW_UP" });
    const [filed] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    await getDatabase()
      .update(messages)
      .set({ conversationId: filed?.conversationId ?? "" })
      .where(eq(messages.id, inItsThread.messageId));
    const { judge, calls } = judgeNaming("REQ-0001", 0.9);

    expect(await assessDuplicate(getAppDatabase(), named, judge)).toEqual(named);
    expect(await assessDuplicate(getAppDatabase(), status, judge)).toEqual(status);
    expect(await assessDuplicate(getAppDatabase(), elsewhere, judge)).toEqual(elsewhere);
    expect(await assessDuplicate(getAppDatabase(), inItsThread, judge)).toEqual(inItsThread);
    expect(calls).toHaveLength(0);
  });
});

// Someone reports a problem, which is filed, then compared with the requests of everyone.
async function reportedBy(
  sender: string,
  title: string,
  options: { trust?: Trust; judge?: DuplicateJudge; text?: string; projectKey?: string } = {},
) {
  const { text = title, projectKey, judge = firstCandidate } = options;
  const turn = await turnFor(sender, text, { title, summary: "" }, options.trust);
  const filed = await createRequest(
    getServerDatabase(),
    turn,
    projectKey === undefined ? {} : { projectKey },
  );
  expect(filed).toMatchObject({ ok: true, value: { created: true } });
  return { turn, link: () => compare(turn, judge) };
}
const firstCandidate: DuplicateJudge = ({ candidates }) =>
  Promise.resolve({ reference: candidates[0]?.reference ?? null, confidence: 0.97 });
const embedderErrors: unknown[] = [];
const compare = (turn: ClassifiedTurn, judge: DuplicateJudge, embedder = testEmbedder) =>
  linkSimilarRequest(getServerDatabase(), turn, {
    judge,
    embedder,
    onEmbedderError: (error) => embedderErrors.push(error),
  });
const linksOf = async () =>
  (await getDatabase().select().from(requests).orderBy(requests.number)).map(
    ({ number, duplicateOfRequestId, duplicateConfirmed, needsReview }, _, all) => ({
      number,
      duplicateOf: all.find((row) => row.id === duplicateOfRequestId)?.number ?? null,
      duplicateConfirmed,
      needsReview,
    }),
  );
const unlinked = { duplicateOf: null, duplicateConfirmed: false, needsReview: false };

const none: DuplicateJudge = () => Promise.resolve({ reference: null, confidence: 1 });

describe("linkSimilarRequest", () => {
  it("links the request of someone to the one of someone else, for the team to decide", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const { link } = await reportedBy(chloe, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });

    expect(await link()).toBe("REQ-0001");

    expect(await linksOf()).toEqual([
      { number: 1, ...unlinked },
      { number: 2, duplicateOf: 1, duplicateConfirmed: false, needsReview: true },
    ]);
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"));
    expect(asked.map((event) => event.data)).toEqual([
      { reason: "POSSIBLE_DUPLICATE", duplicateOf: "REQ-0001", confidence: 0.97 },
    ]);
  });

  it("finds the same problem written without any common word", async () => {
    await file(alice, "Paiement refusé", "La carte bancaire est refusée.");
    for (const title of ["Photos floues", "Police illisible", "Menu cassé", "Bouton gris"]) {
      // Filed one after the other, more recent than the right one.
      // oxlint-disable-next-line no-await-in-loop
      await file(alice, title, "impossible de régler ça, transaction de test");
    }
    const { link } = await reportedBy(chloe, "Impossible de régler par CB sur le SHOP");

    expect(await link()).toBe("REQ-0001");
  });

  it("compares by words when the meaning cannot be computed, and tells it", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const { turn } = await reportedBy(chloe, "Panier vidé", { text: "SHOP" });
    const down = { ...testEmbedder, embed: () => Promise.reject(new Error("Ollama is down")) };
    embedderErrors.length = 0;

    expect(await compare(turn, firstCandidate, down)).toBe("REQ-0001");
    expect(embedderErrors).toEqual([new Error("Ollama is down")]);
  });

  it("compares the request of a stranger, whose project is not known, with those of every project", async () => {
    await reportedBy(bruno, "Le portail plante");
    await file(alice, "Panier vidé", "Le panier se vide.");
    const projects: unknown[] = [];
    const judge: DuplicateJudge = ({ candidates }) => {
      projects.push(...candidates.map(({ project }) => project));
      return firstCandidate({ text: "", candidates });
    };
    const { link } = await reportedBy("eve@evil.example", "Le portail plante", {
      trust: "UNVERIFIED",
      judge,
    });

    expect(await link()).toBe("REQ-0001");
    expect(new Set(projects)).toEqual(new Set(["PORTAL", "SHOP"]));
  });

  it("never compares two known projects with each other", async () => {
    await reportedBy(bruno, "Le portail plante");
    const { link } = await reportedBy(alice, "Le portail plante", {
      projectKey: "SHOP",
      text: "SHOP",
    });

    expect(await link()).toBeUndefined();
  });

  it("makes one link, without a loop, when two people write at the same time", async () => {
    const [first, second] = [
      await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" }),
      await reportedBy(chloe, "Panier vidé", { projectKey: "SHOP", text: "SHOP" }),
    ];

    await Promise.all([first.link(), second.link()]);

    expect((await linksOf()).map((row) => row.duplicateOf)).toEqual([null, 1]);
  });

  it("proposes the original, never one of its confirmed duplicates", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    await reportedBy(chloe, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    await markDuplicate(
      getAppDatabase(),
      { contactId: null },
      { reference: "REQ-0002", duplicateOf: "REQ-0001" },
    );
    const seen: string[] = [];
    const { link } = await reportedBy("eve@evil.example", "Panier vidé", {
      trust: "UNVERIFIED",
      judge: ({ candidates }) => {
        seen.push(...candidates.map(({ reference }) => reference));
        return Promise.resolve({ reference: null, confidence: 1 });
      },
    });

    expect(await link()).toBeUndefined();
    expect(seen).toEqual(["REQ-0001"]);
  });

  it("links the request filed for a follow-up whose request was not found", async () => {
    await reportedBy(alice, "Panier vide sur SHOP");
    const turn = await turnFor(chloe, "Sur SHOP, panier toujours vide", { type: "FOLLOW_UP" });
    expect(await createRequest(getServerDatabase(), turn, {})).toMatchObject({ ok: true });

    expect(await compare(turn, firstCandidate)).toBe("REQ-0001");
  });

  it("does nothing for a message added to an existing request", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const turn = await turnFor(alice, "Toujours vide sur le SHOP.");
    await createRequest(
      getServerDatabase(),
      { ...turn, duplicate: { reference: "REQ-0001", confidence: 0.9 } },
      {},
    );

    expect(await compare(turn, () => Promise.reject(new Error("never asked")))).toBeUndefined();
  });

  it("computes the meaning of a request once, and again when its text changed", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const { turn } = await reportedBy(chloe, "Autre souci", { projectKey: "SHOP", text: "SHOP" });
    const embedded: string[] = [];
    const embedder = {
      ...testEmbedder,
      embed: (texts: string[]) => {
        embedded.push(...texts);
        return testEmbedder.embed(texts, "document");
      },
    };

    await compare(turn, none, embedder);
    await compare(turn, none, embedder);
    await getDatabase()
      .update(requests)
      .set({ title: "Panier plein" })
      .where(eq(requests.number, 1));
    await compare(turn, none, embedder);

    expect(embedded.filter((text) => text !== "SHOP")).toEqual(["Panier vidé", "Panier plein"]);
    expect(await getDatabase().select().from(requestEmbeddings)).toHaveLength(1);

    const model = "another-embedding";
    await compare(turn, none, { ...embedder, model });
    const [stored] = await getDatabase().select().from(requestEmbeddings);
    expect(stored?.embeddingModel).toBe(model);
  });

  it("never stores the meaning of a text that changed while the model read it", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const { turn } = await reportedBy(chloe, "Autre souci", { projectKey: "SHOP", text: "SHOP" });
    const embedder = {
      ...testEmbedder,
      embed: async (texts: string[]) => {
        await getDatabase().update(requests).set({ title: "[effacé]" });
        return testEmbedder.embed(texts, "document");
      },
    };

    await compare(turn, none, embedder);

    expect(await getDatabase().select().from(requestEmbeddings)).toEqual([]);
  });

  it("keeps the vectors already computed when a later call takes too long", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    await getDatabase().execute(sql`
      insert into requests (project_id, type, title, source_channel)
      select project_id, 'BUG', 'Autre souci ' || n, 'EMAIL' from requests, generate_series(1, 20) n
    `);
    const { turn } = await reportedBy(chloe, "Autre souci", { projectKey: "SHOP", text: "SHOP" });
    const sizes: number[] = [];
    const embedder = {
      ...testEmbedder,
      embed: (texts: string[]) => {
        sizes.push(texts.length);
        return sizes.length === 1
          ? testEmbedder.embed(texts, "document")
          : Promise.reject(new Error("Too long"));
      },
    };

    await compare(turn, none, embedder);

    expect(sizes).toEqual([16, 5]);
    expect(await getDatabase().select().from(requestEmbeddings)).toHaveLength(16);
  });

  it("never proposes what a flood left", async () => {
    const flood = await turnFor("eve@evil.example", "Le portail plante", {}, "UNVERIFIED");
    await fileMessageBeyondLimit(getServerDatabase(), flood, "UNVERIFIED", "SENDER");
    const { link } = await reportedBy(bruno, "Le portail plante");

    expect(await link()).toBeUndefined();
  });

  it("makes no link to a request that a person closed while the model compared", async () => {
    await reportedBy(alice, "Panier vidé", { projectKey: "SHOP", text: "SHOP" });
    const { link } = await reportedBy(chloe, "Panier vidé", {
      projectKey: "SHOP",
      text: "SHOP",
      judge: async (input) => {
        await getDatabase()
          .update(requests)
          .set({ status: "CLOSED" })
          .where(eq(requests.number, 1));
        return firstCandidate(input);
      },
    });

    expect(await link()).toBeUndefined();
    expect((await linksOf())[1]).toEqual({ number: 2, ...unlinked });
  });
});

describe("createRequest with a possible duplicate", () => {
  it("never adds a message to the request of someone else, whatever the confidence", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(chloeSlackId, "SHOP : panier vide", {}, "VERIFIED", "SLACK");

    const result = await createRequest(
      getServerDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.99 } },
      {},
    );

    expect(result).toMatchObject({ ok: true, value: { created: true, duplicate: false } });
  });

  it("adds the message to the existing request when the model is confident", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide encore.", {
      title: "Panier vidé",
    });

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.9 } },
      {},
    );

    expect(result).toMatchObject({
      ok: true,
      value: { created: false, duplicate: true, request: { reference: cart } },
    });
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    const [added] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "MESSAGE_ADDED"));
    expect(added?.data).toEqual({ reason: "DUPLICATE", confidence: 0.9 });
    const [message] = await getDatabase()
      .select()
      .from(messages)
      .where(eq(messages.id, turn.messageId));
    expect(message?.requestId).not.toBeNull();
  });

  it("files a new request when a person closed the candidate while the model was comparing", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide encore.", {
      title: "Panier vidé",
    });
    await getDatabase().update(requests).set({ status: "CLOSED" });

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.9 } },
      {},
    );

    expect(result).toMatchObject({ ok: true, value: { created: true, duplicate: false } });
    const [, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second).toMatchObject({ status: "NEW", duplicateOfRequestId: null });
  });

  it("adds a follow-up to its request even once it is closed, for a person to look at it again", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    await getDatabase().update(requests).set({ status: "CLOSED" });
    const turn = await turnFor(alice, "Sur le SHOP, ça recommence.", { type: "FOLLOW_UP" });

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.9 } },
      {},
    );

    expect(result).toMatchObject({
      ok: true,
      value: { created: false, duplicate: true, request: { reference: cart, needsReview: true } },
    });
    const history = await getDatabase().select().from(events).orderBy(events.id);
    expect(history.slice(-2).map(({ type, data }) => ({ type, data }))).toEqual([
      { type: "MESSAGE_ADDED", data: { reason: "FOLLOW_UP", confidence: 0.9 } },
      { type: "REVIEW_REQUESTED", data: { reason: "REPLY_AFTER_CLOSING" } },
    ]);
  });

  it("links a follow-up to the closed request it may continue, for a person to decide", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    await getDatabase().update(requests).set({ status: "CLOSED" });
    const turn = await turnFor(alice, "Sur le SHOP, ça recommence.", { type: "FOLLOW_UP" });

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.6 } },
      {},
    );

    expect(result).toMatchObject({
      ok: true,
      value: { created: true, request: { needsReview: true, status: "NEW" } },
    });
    const [closed, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second?.duplicateOfRequestId).toBe(closed?.id);
    expect(await reviewReasonsOf(getDatabase(), second?.id ?? "")).toEqual(["POSSIBLE_DUPLICATE"]);
  });

  it("files a new request linked to the candidate, for review, when the model is not confident", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide encore.", {
      title: "Panier vidé",
    });

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.6 } },
      {},
    );

    expect(result).toMatchObject({
      ok: true,
      value: { created: true, request: { needsReview: true } },
    });
    const [original, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second?.duplicateOfRequestId).toBe(original?.id);
    const classifiedEvents = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLASSIFIED"));
    expect(classifiedEvents.at(-1)?.data).toMatchObject({ reviewReasons: ["POSSIBLE_DUPLICATE"] });
  });

  it("links the new request to the original when the candidate is a confirmed duplicate", async () => {
    await file(chloe, "Panier vidé", "Le panier se vide.");
    const own = await file(alice, "Panier vidé", "Le panier se vide.");
    const pair = { reference: own, duplicateOf: "REQ-0001" };
    await markDuplicate(getAppDatabase(), { contactId: null }, pair);
    const turn = await turnFor(alice, "Sur le SHOP, le panier se vide encore.");

    await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: own, confidence: 0.6 } },
      {},
    );

    expect((await linksOf())[2]).toMatchObject({ duplicateOf: 1, duplicateConfirmed: false });
  });

  it("adds a confident repeat to the request even when its project is not clear", async () => {
    const cart = await file(alice, "Panier vidé", "Le panier se vide.");
    const turn = await turnFor(alice, "Le panier se vide encore.");
    expect(turn.project.status).toBe("ambiguous");

    const result = await createRequest(
      getAppDatabase(),
      { ...turn, duplicate: { reference: cart, confidence: 0.9 } },
      {},
    );

    expect(result).toMatchObject({ ok: true, value: { duplicate: true } });
  });
});
