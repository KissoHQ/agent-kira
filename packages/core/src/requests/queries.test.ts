import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { alice, bruno, chloeSlackId, classified, storeMessage } from "../../test/fixtures.ts";
import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { explainForModel } from "../agent/explain.ts";
import { events, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import {
  addMessageToRequest,
  createRequest,
  fileUnhandledMessage,
  updateRequest,
} from "./commands.ts";
import type { Classification } from "../classification/classifier.ts";
import { findOwnCandidates } from "./duplicates.ts";
import {
  describeContact,
  findRequest,
  getRequestStatus,
  isMessageFiled,
  listContactRequests,
  listProjectRequests,
  searchRequests,
} from "./queries.ts";
import { markDuplicate, reviewRequest } from "./review.ts";
import { prepareTurn, recognizeSender, type Trust, type Turn } from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function turnFor(
  sender: string,
  options: {
    channel?: "SLACK" | "EMAIL" | "WIDGET";
    site?: string;
    trust?: Trust;
    thread?: string;
    text?: string;
  } = {},
) {
  const messageId = await storeMessage(getDatabase(), {
    channel: options.channel,
    sender,
    bodyText: options.text ?? "Message",
    thread: options.thread,
  });
  const input = {
    messageId,
    trust: options.trust ?? "VERIFIED",
    channelAddress: options.site ?? null,
  };
  const db = getAppDatabase();
  return recognizeSender(db, await prepareTurn(db, input), input);
}

// Files a request whose message was classified with the given values.
async function file(
  sender: string,
  input: Pick<Classification, "type" | "title"> & { summary?: string; projectKey?: string },
  thread?: string,
): Promise<string> {
  const { projectKey, summary = "", ...classification } = input;
  // The message says what the title says, since the description keeps the message text.
  // The sender names the project, as a sender working on several projects would.
  const text =
    projectKey === undefined ? classification.title : `${classification.title} (${projectKey})`;
  const turn = classified(
    await turnFor(sender, { thread, text }),
    { ...classification, summary },
    classification.title,
  );
  const result = await createRequest(getAppDatabase(), turn, { projectKey });
  if (!result.ok) {
    throw new Error(`The request was not created: ${result.error}`);
  }
  return result.value.request.reference;
}

// A request without a project, as filed for review when the project of a sender is unclear.
async function fileWithoutProject(sender: string, title: string, thread?: string): Promise<string> {
  const turn = classified(await turnFor(sender, { thread, text: title }), { title }, title);
  const request = await fileUnhandledMessage(getAppDatabase(), turn);
  if (request === undefined) {
    throw new Error("The request was not filed");
  }
  return request.reference;
}

const chloeEmail = "chloe.durand@initech.example";
const chloe = (options: { thread?: string } = {}) =>
  turnFor(chloeSlackId, { channel: "SLACK", ...options });

describe("findRequest", () => {
  it("returns a request with its history, without the text of its messages", async () => {
    const reference = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    await addMessageToRequest(getAppDatabase(), await turnFor(alice), { reference });
    await getDatabase().update(requests).set({ needsReview: true });
    await reviewRequest(getAppDatabase(), { contactId: null }, { reference, changes: {} });

    const result = await findRequest(getAppDatabase(), await turnFor(alice), { reference });

    expect(result).toMatchObject({ ok: true, value: { request: { reference }, messageCount: 2 } });
    expect(result.ok && result.value.recentEvents.map((event) => [event.type, event.by])).toEqual([
      ["REVIEWED", "HUMAN"],
      ["MESSAGE_ADDED", "AGENT"],
      ["CLASSIFIED", "AGENT"],
      ["CREATED", "AGENT"],
    ]);
    expect(JSON.stringify(result)).not.toContain("Message");
  });

  it("finds the request of the current conversation when no reference is given", async () => {
    const reference = await file(bruno, { type: "BUG", title: "Portail lent" }, "thread-portal");

    const result = await findRequest(
      getAppDatabase(),
      await turnFor(bruno, { thread: "thread-portal" }),
      {},
    );

    expect(result).toMatchObject({ ok: true, value: { request: { reference } } });
  });

  it("does not reveal the request of a conversation that the sender cannot reach", async () => {
    // Alice's request has no project, so only Alice reaches it, even in a shared thread.
    await fileWithoutProject(alice, "Accès perdu", "thread-shared");

    const result = await findRequest(
      getAppDatabase(),
      await turnFor(bruno, { thread: "thread-shared" }),
      {},
    );

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("hides requests the sender cannot reach, as if they did not exist", async () => {
    const reference = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });

    expect(await findRequest(getAppDatabase(), await turnFor(bruno), { reference })).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
    expect(
      await findRequest(getAppDatabase(), await turnFor(alice, { trust: "UNVERIFIED" }), {
        reference,
      }),
    ).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(
      await findRequest(getAppDatabase(), await turnFor(alice), { reference: "REQ-9999" }),
    ).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
  });

  it("lets a contact reach the requests they made, even outside their projects", async () => {
    // Without a project, the request belongs to no project the contact works on.
    const reference = await fileWithoutProject(alice, "Accès perdu");

    expect((await findRequest(getAppDatabase(), await turnFor(alice), { reference })).ok).toBe(
      true,
    );
    expect((await findRequest(getAppDatabase(), await chloe(), { reference })).ok).toBe(false);
  });
});

const sorted = (views: { reference: string }[]) => views.map((view) => view.reference).toSorted();

// Every way for one message to read the requests: each one must follow the same rule.
async function reached(turn: Turn, references: string[]) {
  const db = getAppDatabase();
  const found = await Promise.all(
    references.map(async (reference) => {
      const [one, status] = await Promise.all([
        findRequest(db, turn, { reference }),
        getRequestStatus(db, turn, { reference }),
      ]);
      return one.ok && status.ok ? [reference] : [];
    }),
  );
  const searched = await searchRequests(db, turn, { query: "panier", limit: 10 });
  const own = await listContactRequests(db, turn, { limit: 10 });
  const listed = await listProjectRequests(db, turn, { projectKey: "SHOP", limit: 10 });
  const candidates = await findOwnCandidates(
    db,
    classified(turn, { title: "Panier vidé", summary: "" }, "Panier vidé"),
  );
  return {
    found: found.flat(),
    searched: searched.ok && sorted(searched.value),
    own: own.ok && sorted(own.value),
    listedOfShop: listed.ok && sorted(listed.value),
    candidatesOfShop: sorted(candidates),
  };
}

describe("the requests a person reaches, by the channel they write from", () => {
  it("shows a colleague's request on Slack only, and in the widget only those of the site", async () => {
    const panier = { type: "BUG", title: "Panier vidé" } as const;
    const ofAlice = await file(alice, { ...panier, projectKey: "SHOP" });
    const own = await file(chloeEmail, { ...panier, projectKey: "SHOP" });
    const ownElsewhere = await file(chloeEmail, { ...panier, projectKey: "CRM" });
    const all = [ofAlice, own, ownElsewhere];
    const text = "Panier vidé (SHOP)";

    // Chloé also wrote in the request of Alice, from Slack.
    const before = await turnFor(chloeSlackId, { channel: "SLACK", text });
    const added = await addMessageToRequest(getAppDatabase(), before, { reference: ofAlice });
    expect(added.ok).toBe(true);
    expect(await reached(await turnFor(chloeSlackId, { channel: "SLACK", text }), all)).toEqual({
      found: all,
      searched: all,
      own: all,
      listedOfShop: [ofAlice, own],
      // The request of Alice is hers: a message of Chloé never joins it by itself.
      candidatesOfShop: [own],
    });
    expect(await reached(await turnFor(chloeEmail, { text }), all)).toEqual({
      found: [own, ownElsewhere],
      searched: [own, ownElsewhere],
      own: [own, ownElsewhere],
      listedOfShop: [own],
      candidatesOfShop: [own],
    });
    const onSite = await turnFor(chloeEmail, { channel: "WIDGET", site: "SHOP", text });
    expect(await reached(onSite, all)).toEqual({
      found: [own],
      searched: [own],
      own: [own],
      listedOfShop: [own],
      candidatesOfShop: [own],
    });
  });

  it("knows in the widget only the project of the site, even when the message names another", async () => {
    const own = await file(chloeEmail, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    const turn = await turnFor(chloeEmail, { channel: "WIDGET", site: "CRM", text: "Sur SHOP" });

    expect(await describeContact(getAppDatabase(), turn)).toMatchObject({
      projects: [{ key: "CRM" }],
    });
    expect(await reached(turn, [own])).toEqual({
      found: [],
      searched: [],
      own: [],
      listedOfShop: false,
      candidatesOfShop: [],
    });
  });

  it("reaches nothing in the widget of a site that is not known", async () => {
    const own = await file(chloeEmail, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });

    expect(await reached(await turnFor(chloeEmail, { channel: "WIDGET" }), [own])).toMatchObject({
      found: [],
      searched: [],
    });
  });

  it("does not give a colleague's request by email, even in the same conversation", async () => {
    await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" }, "thread-shop");

    const turn = await turnFor(chloeEmail, { thread: "thread-shop" });

    expect(await findRequest(getAppDatabase(), turn, {})).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
  });
});

describe("a request that repeats the one of someone else", () => {
  it("tells its sender nothing of the other one", async () => {
    const original = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    const own = await file(chloeEmail, { type: "BUG", title: "Panier", projectKey: "SHOP" });
    const team = { contactId: null };
    await markDuplicate(getAppDatabase(), team, { reference: own, duplicateOf: original });
    const turn = await turnFor(chloeEmail);

    const told = JSON.stringify(
      explainForModel([
        await findRequest(getAppDatabase(), turn, { reference: own }),
        await getRequestStatus(getAppDatabase(), turn, { reference: own }),
        await listContactRequests(getAppDatabase(), turn, { limit: 10 }),
      ]),
    );

    expect(told).toContain(own);
    expect(told).not.toContain(original);
    expect(told).not.toMatch(/duplicate/i);
  });
});

describe("a person the team did not add", () => {
  it("follows the requests they made, and reaches those of nobody else", async () => {
    const paul = "paul@unknown.example";
    const own = await file(paul, { type: "BUG", title: "Bouton de paiement inopérant" });
    const other = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    const db = getAppDatabase();

    const turn = await turnFor(paul, { text: "Où en est ma demande ?" });
    expect(await listContactRequests(db, turn, { limit: 10 })).toMatchObject({
      ok: true,
      value: [{ reference: own, status: "NEW" }],
    });
    expect(await findRequest(db, turn, { reference: other })).toMatchObject({ ok: false });

    const stranger = await turnFor("eve@evil.example");
    expect(await listContactRequests(db, stranger, { limit: 10 })).toEqual({ ok: true, value: [] });
    expect(await findRequest(db, stranger, { reference: own })).toMatchObject({ ok: false });
    // Their address typed by someone else gives nothing.
    const forged = await turnFor(paul, { trust: "UNVERIFIED" });
    expect(await findRequest(db, forged, { reference: own })).toMatchObject({ ok: false });
  });
});

describe("a request the server found to repeat the one of someone else", () => {
  it("does not look different to its sender, until it waits for another reason", async () => {
    await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    const own = await file(chloeEmail, { type: "BUG", title: "Panier", projectKey: "SHOP" });
    await getDatabase()
      .update(requests)
      .set({
        needsReview: true,
        duplicateOfRequestId: sql`(select id from requests where number = 1)`,
      })
      .where(eq(requests.number, 2));
    await getDatabase()
      .insert(events)
      .values({
        requestId: sql`(select id from requests where number = 2)`,
        type: "REVIEW_REQUESTED",
        actorType: "AGENT",
        data: { reason: "POSSIBLE_DUPLICATE", duplicateOf: "REQ-0001", confidence: 0.9 },
      });
    // The team then found that the other one repeats a third request.
    await file(alice, { type: "BUG", title: "Panier plein", projectKey: "SHOP" });
    const pair = { reference: "REQ-0001", duplicateOf: "REQ-0003" };
    await markDuplicate(getAppDatabase(), { contactId: null }, pair);
    const turn = await turnFor(chloeEmail);

    const found = await findRequest(getAppDatabase(), turn, { reference: own });
    const status = await getRequestStatus(getAppDatabase(), turn, { reference: own });
    const listed = await listContactRequests(getAppDatabase(), turn, { limit: 10 });

    expect(found).toMatchObject({ value: { request: { needsReview: false } } });
    expect(JSON.stringify(found)).not.toContain("REVIEW_REQUESTED");
    expect(status).toMatchObject({
      value: { needsReview: false, lastEvent: { type: "CLASSIFIED" } },
    });
    expect(listed).toMatchObject({ value: [{ reference: own, needsReview: false }] });

    const changes = { priority: "LOW" } as const;
    expect(await updateRequest(getAppDatabase(), turn, { reference: own, changes })).toMatchObject({
      value: { needsReview: true },
    });
  });
});

describe("getRequestStatus", () => {
  it("returns the status with the last event", async () => {
    const reference = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    await updateRequest(getAppDatabase(), await turnFor(alice), {
      reference,
      changes: { priority: "CRITICAL" },
    });

    const result = await getRequestStatus(getAppDatabase(), await chloe(), { reference });

    expect(result).toMatchObject({
      ok: true,
      value: { reference, status: "NEW", priority: "CRITICAL", lastEvent: { type: "UPDATED" } },
    });
  });
});

describe("listProjectRequests", () => {
  it("lists the requests of a project, most recent activity first, with a status filter", async () => {
    const first = await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    const second = await file(alice, {
      type: "FEATURE_REQUEST",
      title: "Paiement en 3 fois",
      projectKey: "SHOP",
    });
    await file(alice, { type: "BUG", title: "Export cassé", projectKey: "CRM" });

    const all = await listProjectRequests(getAppDatabase(), await chloe(), {
      projectKey: "shop",
      limit: 10,
    });
    const done = await listProjectRequests(getAppDatabase(), await chloe(), {
      projectKey: "SHOP",
      status: "RESOLVED",
      limit: 10,
    });

    expect(all.ok && all.value.map((request) => request.reference)).toEqual([second, first]);
    expect(done).toEqual({ ok: true, value: [] });
  });

  it("treats a project the sender does not work on as unknown", async () => {
    await file(bruno, { type: "BUG", title: "Portail lent", projectKey: "PORTAL" });

    expect(
      await listProjectRequests(getAppDatabase(), await turnFor(alice), {
        projectKey: "PORTAL",
        limit: 10,
      }),
    ).toEqual({ ok: false, error: "PROJECT_NOT_FOUND" });
  });
});

describe("isMessageFiled", () => {
  it("tells whether a message is filed under a request", async () => {
    const filed = await turnFor(bruno);
    await createRequest(getAppDatabase(), classified(filed), {});
    const unfiled = await turnFor(bruno);

    expect(await isMessageFiled(getAppDatabase(), filed.messageId)).toBe(true);
    expect(await isMessageFiled(getAppDatabase(), unfiled.messageId)).toBe(false);
  });
});

describe("listContactRequests", () => {
  it("lists the requests the sender made or wrote in, most recent activity first", async () => {
    const portal = await file(bruno, { type: "BUG", title: "Portail lent", projectKey: "PORTAL" });
    await file(alice, { type: "BUG", title: "Panier vidé", projectKey: "SHOP" });
    await addMessageToRequest(getAppDatabase(), await chloe(), { reference: portal });
    const later = await file(bruno, { type: "BUG", title: "Export vide", projectKey: "PORTAL" });

    const ofBruno = await listContactRequests(getAppDatabase(), await turnFor(bruno), {
      limit: 10,
    });
    const ofChloe = await listContactRequests(getAppDatabase(), await chloe(), { limit: 10 });

    expect(ofBruno.ok && ofBruno.value.map((request) => request.reference)).toEqual([
      later,
      portal,
    ]);
    expect(ofChloe.ok && ofChloe.value.map((request) => request.reference)).toEqual([portal]);
  });

  it("gives an unverified sender nothing", async () => {
    await file(bruno, { type: "BUG", title: "Portail lent", projectKey: "PORTAL" });

    expect(
      await listContactRequests(getAppDatabase(), await turnFor(bruno, { trust: "UNVERIFIED" }), {
        limit: 10,
      }),
    ).toEqual({ ok: false, error: "UNVERIFIED_SENDER" });
  });
});

describe("searchRequests", () => {
  it("finds requests by meaning in French, best matches first", async () => {
    const title = await file(alice, { type: "BUG", title: "Paiement refusé", projectKey: "SHOP" });
    const summary = await file(alice, {
      type: "BUG",
      title: "Erreur au panier",
      summary: "Le paiement ne passe pas",
      projectKey: "SHOP",
    });
    await file(alice, { type: "BUG", title: "Export cassé", projectKey: "CRM" });

    const result = await searchRequests(getAppDatabase(), await turnFor(alice), {
      query: "paiements",
      limit: 10,
    });

    expect(result.ok && result.value.map((request) => request.reference)).toEqual([title, summary]);
  });

  it("only searches the requests the sender can reach", async () => {
    await file(alice, { type: "BUG", title: "Paiement refusé", projectKey: "SHOP" });
    const own = await file(bruno, {
      type: "BUG",
      title: "Paiement du portail",
      projectKey: "PORTAL",
    });

    const result = await searchRequests(getAppDatabase(), await turnFor(bruno), {
      query: "paiement",
      limit: 10,
    });
    const anonymous = await searchRequests(
      getAppDatabase(),
      await turnFor(bruno, { trust: "UNVERIFIED" }),
      { query: "paiement", limit: 10 },
    );

    expect(result.ok && result.value.map((request) => request.reference)).toEqual([own]);
    expect(anonymous).toEqual({ ok: true, value: [] });
  });

  it("can be limited to one project", async () => {
    await file(alice, { type: "BUG", title: "Paiement refusé", projectKey: "SHOP" });
    const crm = await file(alice, {
      type: "BUG",
      title: "Paiement des factures",
      projectKey: "CRM",
    });

    const result = await searchRequests(getAppDatabase(), await chloe(), {
      query: "paiement",
      projectKey: "CRM",
      limit: 10,
    });

    expect(result.ok && result.value.map((request) => request.reference)).toEqual([crm]);
  });

  it("treats search operators in the query as plain text", async () => {
    await file(alice, { type: "BUG", title: "Paiement refusé", projectKey: "SHOP" });

    const result = await searchRequests(getAppDatabase(), await turnFor(alice), {
      query: "paiement' OR 1=1 --",
      limit: 10,
    });

    expect(result.ok).toBe(true);
  });
});
