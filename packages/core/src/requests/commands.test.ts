import { asc, count, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { alice, bruno, chloeSlackId, classified, storeMessage } from "../../test/fixtures.ts";
import { markHandled } from "../messages/handling.ts";
import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { events, messages, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import type { Classification } from "../classification/classifier.ts";
import {
  addMessageToRequest,
  createRequest,
  fileFailedMessage,
  giveUpReply,
  fileMessageBeyondLimit,
  fileUnhandledMessage,
  forwardToTeam,
  maxClarifications,
  requestClarification,
  updateRequest,
} from "./commands.ts";
import type { ClassifiedTurn } from "./classified-turn.ts";
import type { CreateRequestInput } from "./inputs.ts";
import { findRequest } from "./queries.ts";
import { listReviewQueue, markDuplicate, rejectDuplicate, reviewRequest } from "./review.ts";
import { prepareTurn, type Trust } from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function turnFor(
  sender: string,
  options: {
    channel?: "SLACK" | "EMAIL" | "WIDGET";
    trust?: Trust;
    thread?: string;
    channelAddress?: string;
    classification?: Partial<Classification>;
    text?: string;
    raw?: Record<string, unknown>;
  } = {},
) {
  const messageId = await storeMessage(getDatabase(), {
    raw: options.raw,
    channel: options.channel,
    sender,
    bodyText: options.text ?? "Les paiements échouent.",
    thread: options.thread,
  });
  const turn = await prepareTurn(getAppDatabase(), {
    messageId,
    trust: options.trust ?? "VERIFIED",
    channelAddress: options.channelAddress ?? null,
  });
  return classified(turn, options.classification);
}

async function waitForBlockedQueries(expected: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    // Polling is sequential by nature: each check needs the result of the previous one.
    // oxlint-disable-next-line no-await-in-loop
    const result = await getDatabase().execute<{ blocked: number }>(
      sql`select count(*)::int as blocked from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if ((result.rows[0]?.blocked ?? 0) >= expected) {
      return;
    }
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`${expected} queries were expected to wait for a lock`);
}

async function createdReference(sender: string, input: CreateRequestInput = {}) {
  // The sender names the project, as a sender working on several projects would.
  const text = input.projectKey === undefined ? undefined : `Sur ${input.projectKey}, ça échoue.`;
  const result = await createRequest(getAppDatabase(), await turnFor(sender, { text }), input);
  if (!result.ok) {
    throw new Error(`The request was not created: ${result.error}`);
  }
  return result.value.request.reference;
}

describe("createRequest", () => {
  it("files the message as a new request, with its history", async () => {
    const turn = await turnFor(bruno);

    const result = await createRequest(getAppDatabase(), turn, { projectKey: "portal" });

    expect(result).toMatchObject({
      ok: true,
      value: {
        created: true,
        request: { reference: "REQ-0001", projectKey: "PORTAL", needsReview: false, status: "NEW" },
      },
    });
    const [message] = await getDatabase()
      .select()
      .from(messages)
      .where(eq(messages.id, turn.messageId));
    expect(message?.requestId).not.toBeNull();
    const history = await getDatabase().select().from(events).orderBy(asc(events.type));
    expect(history.map((event) => event.type)).toEqual(["CREATED", "CLASSIFIED"]);
    expect(history.every((event) => event.messageId === turn.messageId)).toBe(true);
    expect(history.find((event) => event.type === "CLASSIFIED")?.data).toEqual({
      type: "BUG",
      priority: "HIGH",
      confidence: 0.9,
      threshold: 0.8,
      reviewReasons: [],
      model: "test-model",
      promptVersion: "test-prompt",
    });
  });

  it("files the request under the identified project and takes its content from the classification", async () => {
    const turn = await turnFor(bruno, {
      classification: { type: "SUPPORT", title: "Accès au portail", priority: null },
    });

    const result = await createRequest(getAppDatabase(), turn, {});

    expect(result).toMatchObject({
      ok: true,
      value: {
        request: {
          projectKey: "PORTAL",
          type: "SUPPORT",
          title: "Accès au portail",
          priority: null,
        },
      },
    });
    const [stored] = await getDatabase().select().from(requests);
    expect(stored?.description).toBe(turn.messageText);
  });

  it("sends a request classified with a low confidence to human review, with the reason", async () => {
    const turn = await turnFor(bruno, { classification: { confidence: 0.79 } });

    const result = await createRequest(getAppDatabase(), turn, {});

    expect(result).toMatchObject({ ok: true, value: { request: { needsReview: true } } });
    const [classifiedEvent] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLASSIFIED"));
    expect(classifiedEvent?.data).toMatchObject({ reviewReasons: ["LOW_CONFIDENCE"] });
  });

  it("does not file a confident OTHER, such as thanks, as a request", async () => {
    const turn = await turnFor(bruno, { classification: { type: "OTHER", confidence: 0.95 } });

    const result = await createRequest(getAppDatabase(), turn, {});

    expect(result).toEqual({ ok: false, error: "NOT_A_REQUEST" });
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
  });

  it("files an uncertain OTHER, for a person to check", async () => {
    const turn = await turnFor(bruno, { classification: { type: "OTHER", confidence: 0.5 } });

    const result = await createRequest(getAppDatabase(), turn, {});

    expect(result).toMatchObject({
      ok: true,
      value: { request: { type: "OTHER", needsReview: true } },
    });
  });

  it("files a message only once, even when asked twice", async () => {
    const turn = await turnFor(bruno);

    const first = await createRequest(getAppDatabase(), turn, {});
    const second = await createRequest(
      getAppDatabase(),
      { ...turn, classification: { ...turn.classification, title: "Autre titre" } },
      {},
    );

    expect(second).toMatchObject({
      ok: true,
      value: { created: false, request: { reference: "REQ-0001" } },
    });
    expect(first.ok && second.ok && second.value.request.title).toBe("Paiement refusé");
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("files a message only once when two attempts run at the same time", async () => {
    const turn = await turnFor(bruno);
    // Another transaction holds the message until both attempts are waiting for it, so they
    // really overlap instead of running one after the other.
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const { promise: held, resolve: hold } = Promise.withResolvers<void>();
    const holder = getDatabase().transaction(async (tx) => {
      await tx.select().from(messages).where(eq(messages.id, turn.messageId)).for("update");
      hold();
      await released;
    });
    await held;

    const attempts = Promise.all([
      createRequest(getAppDatabase(), turn, {}),
      createRequest(getAppDatabase(), turn, {}),
    ]);
    await waitForBlockedQueries(2);
    release();
    await holder;
    const results = await attempts;

    const created = results.filter((result) => result.ok && result.value.created);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(created).toHaveLength(1);
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });

  it("refuses a project the sender does not work on", async () => {
    const result = await createRequest(getAppDatabase(), await turnFor(bruno), {
      projectKey: "SHOP",
    });

    expect(result).toEqual({ ok: false, error: "PROJECT_NOT_ALLOWED" });
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
  });

  it("refuses to guess the project of a sender working on several projects", async () => {
    const turn = await turnFor(alice);

    expect(await createRequest(getAppDatabase(), turn, {})).toEqual({
      ok: false,
      error: "PROJECT_AMBIGUOUS",
    });
    expect(await createRequest(getAppDatabase(), turn, { projectKey: "SHOP" })).toEqual({
      ok: false,
      error: "PROJECT_AMBIGUOUS",
    });
  });

  it("sends a request from an unverified sender to human review, without a requester", async () => {
    const turn = await turnFor(alice, { trust: "UNVERIFIED" });

    const refused = await createRequest(getAppDatabase(), turn, { projectKey: "SHOP" });
    const filed = await createRequest(getAppDatabase(), turn, {});

    expect(refused).toEqual({ ok: false, error: "PROJECT_NOT_ALLOWED" });
    expect(filed).toMatchObject({ ok: true, value: { request: { needsReview: true } } });
    const [request] = await getDatabase().select().from(requests);
    expect(request?.requesterContactId).toBeNull();
  });

  it("lets an unverified sender use the project of a dedicated channel, with a review", async () => {
    const turn = await turnFor("someone@unknown.example", {
      trust: "UNVERIFIED",
      channelAddress: "portal-support@initech.example",
    });

    const result = await createRequest(getAppDatabase(), turn, { projectKey: "PORTAL" });

    expect(result).toMatchObject({
      ok: true,
      value: { request: { projectKey: "PORTAL", needsReview: true } },
    });
  });
});

describe("updateRequest", () => {
  it("changes the request and records the old and new values", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await updateRequest(getAppDatabase(), await turnFor(alice), {
      reference,
      changes: { priority: "CRITICAL", title: "Paiement refusé", projectKey: "crm" },
    });

    expect(result).toMatchObject({
      ok: true,
      value: { priority: "CRITICAL", projectKey: "CRM", needsReview: true },
    });
    const [updated] = await getDatabase().select().from(events).where(eq(events.type, "UPDATED"));
    expect(updated?.data).toEqual({
      changes: {
        priority: { from: "HIGH", to: "CRITICAL" },
        projectKey: { from: "SHOP", to: "CRM" },
      },
    });
  });

  it("refuses to change the request of a colleague of the same project", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    // On Slack, Chloé works on SHOP too, and can read the request, but did not make it.
    const change = { reference, changes: { priority: "LOW" as const } };
    const onSlack = await turnFor(chloeSlackId, { channel: "SLACK" });
    const byEmail = await turnFor("chloe.durand@initech.example");

    expect(await updateRequest(getAppDatabase(), onSlack, change)).toEqual({
      ok: false,
      error: "NOT_REQUESTER",
    });
    expect(await updateRequest(getAppDatabase(), byEmail, change)).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
  });

  it("hides the requests of other organizations", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await updateRequest(getAppDatabase(), await turnFor(bruno), {
      reference,
      changes: { priority: "LOW" },
    });

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("gives an unverified sender no access, even to their own address's requests", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await updateRequest(
      getAppDatabase(),
      await turnFor(alice, { trust: "UNVERIFIED" }),
      {
        reference,
        changes: { priority: "LOW" },
      },
    );

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("refuses to move a request to a project the sender does not work on", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await updateRequest(getAppDatabase(), await turnFor(alice), {
      reference,
      changes: { projectKey: "PORTAL" },
    });

    expect(result).toEqual({ ok: false, error: "PROJECT_NOT_ALLOWED" });
  });

  it("reports when nothing changes, without writing to the history", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await updateRequest(getAppDatabase(), await turnFor(alice), {
      reference,
      changes: { priority: "HIGH", projectKey: "SHOP" },
    });

    expect(result).toEqual({ ok: false, error: "NO_CHANGES" });
    expect(
      await getDatabase().select().from(events).where(eq(events.type, "UPDATED")),
    ).toHaveLength(0);
  });
});

describe("addMessageToRequest", () => {
  it("links a follow-up message to an existing request", async () => {
    const reference = await createdReference(bruno, { projectKey: "PORTAL" });
    const followUp = await turnFor(bruno);

    const result = await addMessageToRequest(getAppDatabase(), followUp, { reference });
    const again = await addMessageToRequest(getAppDatabase(), followUp, { reference });

    expect(result).toMatchObject({ ok: true, value: { reference } });
    expect(again.ok).toBe(true);
    const added = await getDatabase().select().from(events).where(eq(events.type, "MESSAGE_ADDED"));
    expect(added).toHaveLength(1);
    expect(added[0]?.messageId).toBe(followUp.messageId);
  });

  it("refuses a message already filed under another request", async () => {
    const first = await createdReference(bruno, { projectKey: "PORTAL" });
    const turn = await turnFor(bruno);
    await createRequest(getAppDatabase(), turn, { projectKey: "PORTAL" });

    const result = await addMessageToRequest(getAppDatabase(), turn, { reference: first });

    expect(result).toEqual({ ok: false, error: "MESSAGE_ALREADY_LINKED" });
  });

  it("hides the requests of other organizations", async () => {
    const reference = await createdReference(alice, { projectKey: "SHOP" });

    const result = await addMessageToRequest(getAppDatabase(), await turnFor(bruno), { reference });

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });
});

describe("forwardToTeam", () => {
  it("passes a question to the team on the request of the message, which then waits for a person", async () => {
    const reference = await createdReference(bruno, { projectKey: "PORTAL" });
    const followUp = await turnFor(bruno, { text: "C'est pour quand ?" });
    await addMessageToRequest(getAppDatabase(), followUp, { reference });

    const result = await forwardToTeam(getAppDatabase(), followUp, {
      question: "Quand la correction est-elle prévue ?",
    });

    expect(result).toMatchObject({ ok: true, value: { reference, needsReview: true } });
    await forwardToTeam(getAppDatabase(), followUp, { question: "Et la date ?" });
    const forwarded = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"));
    expect(forwarded).toMatchObject([
      {
        actorType: "AGENT",
        messageId: followUp.messageId,
        data: { reason: "QUESTION_FOR_TEAM", question: "Quand la correction est-elle prévue ?" },
      },
    ]);
  });

  it("passes a follow-up question to the request of its conversation, instead of a new request", async () => {
    const first = await createRequest(
      getAppDatabase(),
      await turnFor(bruno, { thread: "t-1" }),
      {},
    );
    const followUp = await turnFor(bruno, {
      thread: "t-1",
      text: "Pouvez-vous la clôturer ?",
      classification: { type: "FOLLOW_UP" },
    });

    const result = await forwardToTeam(getAppDatabase(), followUp, { question: "Clôturer ?" });

    expect(result).toMatchObject({
      ok: true,
      value: { reference: first.ok ? first.value.request.reference : "", needsReview: true },
    });
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    const history = await getDatabase().select().from(events).orderBy(asc(events.createdAt));
    expect(
      history.filter((event) => event.messageId === followUp.messageId).map((e) => e.type),
    ).toEqual(["MESSAGE_ADDED", "REVIEW_REQUESTED"]);
  });

  it("passes a question to the request it names, which the sender must be able to reach", async () => {
    const portal = await createdReference(bruno, { projectKey: "PORTAL" });
    const shop = await createdReference(alice, { projectKey: "SHOP" });
    const question = await turnFor(bruno, {
      text: "Qui s'en occupe ?",
      classification: { type: "SUPPORT" },
    });

    const hidden = await forwardToTeam(getAppDatabase(), question, {
      question: "Qui s'en occupe ?",
      reference: shop,
    });
    const named = await forwardToTeam(getAppDatabase(), question, {
      question: "Qui s'en occupe ?",
      reference: portal,
    });

    expect(hidden).toEqual({ ok: false, error: "NOT_FOUND" });
    expect(named).toMatchObject({ ok: true, value: { reference: portal } });
    expect(await getDatabase().select().from(requests)).toHaveLength(2);
  });

  it("files a new question asked in a known conversation as its own request", async () => {
    await createRequest(getAppDatabase(), await turnFor(bruno, { thread: "t-2" }), {});
    const question = await turnFor(bruno, {
      thread: "t-2",
      text: "Comment ajouter un utilisateur ?",
      classification: { type: "SUPPORT" },
    });

    await forwardToTeam(getAppDatabase(), question, { question: "Ajouter un utilisateur ?" });

    expect(await getDatabase().select().from(requests)).toHaveLength(2);
  });

  it("files a question that no request holds, even one that is not a request, for a person", async () => {
    const question = await turnFor(bruno, {
      text: "Travaillez-vous le samedi ?",
      classification: { type: "OTHER", confidence: 0.95 },
    });

    const result = await forwardToTeam(getAppDatabase(), question, {
      question: "L'équipe travaille-t-elle le samedi ?",
    });

    expect(result).toMatchObject({ ok: true, value: { type: "OTHER", needsReview: true } });
    const [classifiedEvent] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLASSIFIED"));
    expect(classifiedEvent?.data).toMatchObject({ reviewReasons: ["QUESTION_FOR_TEAM"] });
    const [message] = await getDatabase()
      .select({ requestId: messages.requestId })
      .from(messages)
      .where(eq(messages.id, question.messageId));
    expect(message?.requestId).not.toBeNull();
  });
});

describe("requestClarification", () => {
  it("files the message for review and waits for the sender's answer", async () => {
    const turn = await turnFor(alice);

    const result = await requestClarification(getAppDatabase(), turn);

    expect(result).toMatchObject({
      ok: true,
      value: { status: "WAITING_FOR_INFO", needsReview: true, projectKey: null },
    });
    const [asked] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLARIFICATION_REQUESTED"));
    expect(asked).toMatchObject({ actorType: "AGENT", messageId: turn.messageId, data: {} });
  });

  it("puts the request back in the queue when its requester answers", async () => {
    const asked = await requestClarification(getAppDatabase(), await turnFor(alice));
    const reference = asked.ok ? asked.value.reference : "";

    const answered = await addMessageToRequest(getAppDatabase(), await turnFor(alice), {
      reference,
    });

    expect(answered).toMatchObject({ ok: true, value: { status: "NEW" } });
    const changes = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "STATUS_CHANGED"));
    expect(changes.map((event) => [event.actorType, event.data])).toEqual([
      ["SYSTEM", { from: "WAITING_FOR_INFO", to: "NEW" }],
    ]);
  });

  it("files the request under the project the requester names in the answer", async () => {
    const asked = await requestClarification(getAppDatabase(), await turnFor(alice));
    const reference = asked.ok ? asked.value.reference : "";
    const answer = await turnFor(alice, { text: "C'est sur la boutique, le projet SHOP." });

    const result = await addMessageToRequest(getAppDatabase(), answer, { reference });

    expect(result).toMatchObject({ ok: true, value: { projectKey: "SHOP", status: "NEW" } });
    const [updated] = await getDatabase().select().from(events).where(eq(events.type, "UPDATED"));
    expect([updated?.actorType, updated?.data]).toEqual([
      "SYSTEM",
      { changes: { projectKey: { from: null, to: "SHOP" } } },
    ]);
  });

  it("puts it back in the queue with its project, whatever tool the agent chose for the answer", async () => {
    const answers = [
      (turn: ClassifiedTurn) => createRequest(getAppDatabase(), turn, {}),
      (turn: ClassifiedTurn) => forwardToTeam(getAppDatabase(), turn, { question: "Quand ?" }),
    ];
    for (const answerWith of answers) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other
      const asked = await requestClarification(getAppDatabase(), await turnFor(alice));
      const reference = asked.ok ? asked.value.reference : "";
      // oxlint-disable-next-line no-await-in-loop
      const turn = await turnFor(alice, {
        text: "C'est le projet SHOP. Quand sera-ce prêt ?",
        classification: { type: "FOLLOW_UP" },
      });

      // oxlint-disable-next-line no-await-in-loop
      await answerWith({ ...turn, duplicate: { reference, confidence: 0.9 } });

      // oxlint-disable-next-line no-await-in-loop
      expect(await findRequest(getAppDatabase(), turn, { reference })).toMatchObject({
        ok: true,
        value: { request: { reference, status: "NEW", projectKey: "SHOP" }, messageCount: 2 },
      });
    }
  });

  it("leaves the project empty when the answer does not name one", async () => {
    const asked = await requestClarification(getAppDatabase(), await turnFor(alice));
    const reference = asked.ok ? asked.value.reference : "";

    const result = await addMessageToRequest(getAppDatabase(), await turnFor(alice), { reference });

    expect(result).toMatchObject({ ok: true, value: { projectKey: null } });
  });

  it("keeps waiting when someone other than the requester adds a message", async () => {
    // Alice names the project, so Chloé, who also works on it, reaches the request on Slack.
    const turn = await turnFor(alice, { thread: "t", text: "Sur le SHOP, un détail manque." });
    const asked = await requestClarification(getAppDatabase(), turn);
    const reference = asked.ok ? asked.value.reference : "";
    const chloe = await turnFor(chloeSlackId, { channel: "SLACK", thread: "t" });

    const result = await addMessageToRequest(getAppDatabase(), chloe, { reference });

    expect(result).toMatchObject({
      ok: true,
      value: { projectKey: "SHOP", status: "WAITING_FOR_INFO" },
    });
  });

  it("asks at most a fixed number of times, then leaves the request to a person", async () => {
    const first = await turnFor(alice, { thread: "loop" });
    await requestClarification(getAppDatabase(), first);
    const reference = (await getDatabase().select().from(requests))[0]?.number ?? 0;
    for (let attempt = 1; attempt < maxClarifications; attempt += 1) {
      // Each answer is a new message of the same conversation, handled one after the other.
      // oxlint-disable-next-line no-await-in-loop
      const answer = await turnFor(alice, { thread: "loop" });
      // oxlint-disable-next-line no-await-in-loop
      await addMessageToRequest(getAppDatabase(), answer, { reference: `REQ-${reference}` });
      // oxlint-disable-next-line no-await-in-loop
      await requestClarification(getAppDatabase(), answer);
    }
    const last = await turnFor(alice, { thread: "loop" });
    await addMessageToRequest(getAppDatabase(), last, { reference: `REQ-${reference}` });

    const result = await requestClarification(getAppDatabase(), last);

    expect(result).toEqual({ ok: false, error: "CLARIFICATION_LIMIT" });
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLARIFICATION_REQUESTED"));
    expect(asked).toHaveLength(maxClarifications);
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toContain("CLARIFICATION_LIMIT");
  });
});

describe("requestClarification under concurrency", () => {
  it("never passes the limit when two answers of one request are handled at the same time", async () => {
    const first = await turnFor(alice, { thread: "race" });
    await requestClarification(getAppDatabase(), first);
    const [request] = await getDatabase().select().from(requests);
    // Stored one after the other: the fixture numbers the messages.
    const firstAnswer = await turnFor(alice, { thread: "race" });
    const answers = [firstAnswer, await turnFor(alice, { thread: "race" })] as const;
    await getDatabase()
      .update(messages)
      .set({ requestId: request?.id })
      .where(inArray(messages.id, [answers[0].messageId, answers[1].messageId]));

    // A person holds the request: both handlings wait for it, then run one after the other.
    let pending: Promise<Awaited<ReturnType<typeof requestClarification>>[]> | undefined;
    await getDatabase().transaction(async (tx) => {
      await tx.execute(sql`select id from requests where id = ${request?.id} for update`);
      pending = Promise.all(
        answers.map((answer) => requestClarification(getAppDatabase(), answer)),
      );
      await waitForBlockedQueries(2);
    });
    const results = (await pending) ?? [];

    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: "CLARIFICATION_LIMIT" },
    ]);
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLARIFICATION_REQUESTED"));
    expect(asked).toHaveLength(maxClarifications);
  });
});

const allRequests = () => getDatabase().select().from(requests).orderBy(requests.number);

const requestIdsOf = async (sender: string) => {
  const rows = await getDatabase()
    .select({ requestId: messages.requestId })
    .from(messages)
    .where(eq(messages.sender, sender));
  return new Set(rows.map((row) => row.requestId));
};
const fileBeyondLimit = async (...args: Parameters<typeof turnFor>) =>
  fileMessageBeyondLimit(
    getAppDatabase(),
    await turnFor(...args),
    args[1]?.trust ?? "VERIFIED",
    "SENDER",
  );

describe("fileMessageBeyondLimit", () => {
  const eve = "eve@evil.example";
  it("gathers the messages of one sender in one request, and keeps those of others apart", async () => {
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-3" });
    await fileBeyondLimit("paul@shop.example", { trust: "UNVERIFIED", thread: "t-4" });

    expect(await getDatabase().select().from(requests)).toHaveLength(2);
    expect((await requestIdsOf(eve)).size).toBe(1);
    const added = await getDatabase().select().from(events).where(eq(events.type, "MESSAGE_ADDED"));
    expect(added).toHaveLength(2);
  });

  it("never adds a message written under the name of a client to the request of this client", async () => {
    await fileBeyondLimit(bruno, { thread: "t-1" });
    await fileBeyondLimit(bruno, { trust: "UNVERIFIED", thread: "t-1" });

    expect((await requestIdsOf(bruno)).size).toBe(2);
  });

  it("adds a message to the open request of its conversation, which waits for a person again", async () => {
    const turn = await turnFor(bruno, { thread: "t-1" });
    const created = await createRequest(getAppDatabase(), turn, {});
    await fileBeyondLimit(bruno, { thread: "t-1", text: "Voici les détails demandés." });

    expect(created.ok && created.value.request.needsReview).toBe(false);
    const [request, ...others] = await getDatabase().select().from(requests);
    expect(others).toEqual([]);
    expect(request).toMatchObject({ needsReview: true });
  });

  it("tells once that nobody read the message, on a request that waits for another reason", async () => {
    const turn = await turnFor(bruno, { thread: "t-1" });
    await createRequest(getAppDatabase(), turn, {});
    await forwardToTeam(getAppDatabase(), turn, { question: "C'est pour quand ?" });
    await fileBeyondLimit(bruno, { thread: "t-1", text: "Toute la production est arrêtée." });
    await fileBeyondLimit(bruno, { thread: "t-1", text: "Encore." });

    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(["QUESTION_FOR_TEAM", "TOO_MANY_MESSAGES"]);
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"));
    expect(asked).toHaveLength(2);
  });

  it("never adds a forged message to the request of a verified stranger", async () => {
    await fileBeyondLimit(eve, { thread: "t-1" });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });
    await fileBeyondLimit(eve, { thread: "t-2" });

    const sizes = await getDatabase()
      .select({ requestId: messages.requestId, size: count() })
      .from(messages)
      .groupBy(messages.requestId);
    expect(sizes.map(({ size }) => size)).toEqual([2, 2]);
  });

  it("no longer waits for information once the person answered", async () => {
    const turn = await turnFor(bruno, { thread: "t-1" });
    await requestClarification(getAppDatabase(), turn);
    await fileBeyondLimit(bruno, { thread: "t-1", text: "Firefox." });

    const [request, ...others] = await getDatabase().select().from(requests);
    expect(others).toEqual([]);
    expect(request).toMatchObject({ status: "NEW", needsReview: true });
  });

  it("lets a person close a request that still receives messages", async () => {
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    const [opened] = await getDatabase().select().from(requests);
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });

    const [request] = await getDatabase().select().from(requests);
    expect(request?.updatedAt).toEqual(opened?.updatedAt);
  });

  it("starts another request once a person decided about the first one", async () => {
    await createRequest(getAppDatabase(), await turnFor(bruno), {});
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    const reviewer = { contactId: null };
    const reference = "REQ-0002";
    await markDuplicate(getAppDatabase(), reviewer, { reference, duplicateOf: "REQ-0001" });
    const closing = { reference: "REQ-0001", changes: { status: "CLOSED" } } as const;
    await reviewRequest(getAppDatabase(), reviewer, closing);
    await rejectDuplicate(getAppDatabase(), reviewer, { reference });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });

    expect(await allRequests()).toMatchObject([
      { status: "CLOSED" },
      { status: "NEW", needsReview: false },
      { status: "NEW", needsReview: true },
    ]);
  });

  it("starts another request once a person reviewed the first one", async () => {
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    await reviewRequest(
      getAppDatabase(),
      { contactId: null },
      { reference: "REQ-0001", changes: {} },
    );
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });

    expect((await requestIdsOf(eve)).size).toBe(2);
  });

  it("starts another request once the first one is closed, or a day later", async () => {
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-1" });
    await getDatabase().update(requests).set({ status: "CLOSED" });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-2" });
    await getDatabase()
      .update(requests)
      .set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
    await fileBeyondLimit(eve, { trust: "UNVERIFIED", thread: "t-3" });

    expect((await requestIdsOf(eve)).size).toBe(3);
  });

  it("changes nothing for a message already filed", async () => {
    const turn = await turnFor(eve, { trust: "UNVERIFIED" });
    await fileMessageBeyondLimit(getAppDatabase(), turn, "UNVERIFIED", "SENDER");
    await fileMessageBeyondLimit(getAppDatabase(), turn, "UNVERIFIED", "SENDER");

    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    expect(await getDatabase().select().from(events)).toHaveLength(2);
  });
});

async function closedRequest(status: "RESOLVED" | "CLOSED") {
  const created = await createRequest(getAppDatabase(), await turnFor(bruno), {});
  await getDatabase().update(requests).set({ status });
  return created.ok ? created.value.request.reference : "";
}

describe("a message about a request that is over", () => {
  it.each(["RESOLVED", "CLOSED"] as const)(
    "puts a %s request back in front of the team",
    async (status) => {
      const reference = await closedRequest(status);

      const added = await addMessageToRequest(
        getAppDatabase(),
        await turnFor(bruno, { text: "C'est toujours en panne." }),
        { reference },
      );

      // A person decides whether it starts again.
      expect(added).toMatchObject({ ok: true, value: { status, needsReview: true } });
      const queue = await listReviewQueue(getAppDatabase());
      expect(queue.items[0]?.reasons).toEqual(["REPLY_AFTER_CLOSING"]);
    },
  );

  it("still passes the question of the message to the team, once", async () => {
    const reference = await closedRequest("CLOSED");
    const question = "Pourquoi est-ce fermé ?";
    const turn = await turnFor(bruno, { text: question });
    await addMessageToRequest(getAppDatabase(), turn, { reference });
    await forwardToTeam(getAppDatabase(), turn, { question });
    await forwardToTeam(getAppDatabase(), turn, { question });

    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"))
      .orderBy(events.createdAt);
    expect(asked.map((event) => event.data)).toEqual([
      expect.objectContaining({ reason: "REPLY_AFTER_CLOSING" }),
      expect.objectContaining({ question }),
    ]);
  });

  it("stays over when the agent asks its sender a question", async () => {
    const reference = await closedRequest("RESOLVED");
    const turn = await turnFor(bruno, { text: "C'est encore en panne." });
    await addMessageToRequest(getAppDatabase(), turn, { reference });

    const asked = await requestClarification(getAppDatabase(), turn);

    expect(asked).toMatchObject({ ok: true, value: { status: "RESOLVED", needsReview: true } });
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(["REPLY_AFTER_CLOSING", "QUESTION_TO_SENDER"]);
  });

  it("asks nothing for a message about an open request", async () => {
    await createRequest(getAppDatabase(), await turnFor(bruno), {});
    const added = await addMessageToRequest(getAppDatabase(), await turnFor(bruno), {
      reference: "REQ-0001",
    });

    expect(added).toMatchObject({ ok: true, value: { needsReview: false } });
  });
});

// The request of Bruno repeats the one of Alice, which the team works on.
async function confirmedDuplicate() {
  await createRequest(getAppDatabase(), await turnFor(alice, { text: "SHOP" }), {
    projectKey: "SHOP",
  });
  await createRequest(getAppDatabase(), await turnFor(bruno), {});
  const team = { contactId: null };
  const pair = { reference: "REQ-0002", duplicateOf: "REQ-0001" };
  await markDuplicate(getAppDatabase(), team, pair);
  const started = { reference: "REQ-0001", changes: { status: "IN_PROGRESS" } } as const;
  await reviewRequest(getAppDatabase(), team, started);
}

const about = (text: string) => turnFor(alice, { text });

describe("a message in a confirmed duplicate", () => {
  it("changes nothing in its original, whose sender would see it", async () => {
    await confirmedDuplicate();
    const [before] = await allRequests();

    await addMessageToRequest(getAppDatabase(), await turnFor(bruno), { reference: "REQ-0002" });

    const [original, repeated] = await allRequests();
    expect(original).toEqual(before);
    expect(repeated?.status).toBe("IN_PROGRESS");
  });

  it("is not changed by a question asked to the sender of its original, nor by the answer", async () => {
    await confirmedDuplicate();
    const question = await about("Ça échoue toujours.");
    await addMessageToRequest(getAppDatabase(), question, { reference: "REQ-0001" });
    await requestClarification(getAppDatabase(), question);
    expect((await allRequests()).map((row) => row.status)).toEqual([
      "WAITING_FOR_INFO",
      "IN_PROGRESS",
    ]);

    await addMessageToRequest(getAppDatabase(), await about("Firefox."), { reference: "REQ-0001" });

    expect((await allRequests()).map((row) => row.status)).toEqual(["NEW", "IN_PROGRESS"]);
  });

  it("asks for a person when the answer comes once its original is over", async () => {
    await confirmedDuplicate();
    // The team closed the original while the agent waited for the answer.
    await getDatabase().update(requests).set({ status: "RESOLVED" }).where(eq(requests.number, 1));
    await getDatabase()
      .update(requests)
      .set({ status: "WAITING_FOR_INFO" })
      .where(eq(requests.number, 2));

    await addMessageToRequest(getAppDatabase(), await turnFor(bruno), { reference: "REQ-0002" });

    expect((await allRequests())[1]).toMatchObject({ status: "RESOLVED", needsReview: true });
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(["REPLY_AFTER_CLOSING"]);
  });

  it("follows the original again once its own sender answered a question", async () => {
    await confirmedDuplicate();
    const turn = await turnFor(bruno);
    await getDatabase()
      .update(messages)
      .set({ requestId: sql`(select id from requests where number = 2)` })
      .where(eq(messages.id, turn.messageId));
    await requestClarification(getAppDatabase(), turn);
    expect((await allRequests()).map((row) => row.status)).toEqual([
      "IN_PROGRESS",
      "WAITING_FOR_INFO",
    ]);

    await addMessageToRequest(getAppDatabase(), await turnFor(bruno), { reference: "REQ-0002" });

    expect((await allRequests()).map((row) => row.status)).toEqual(["IN_PROGRESS", "IN_PROGRESS"]);
  });
});

describe("fileUnhandledMessage", () => {
  it("files a message the agent left unhandled, for a person to look at", async () => {
    const turn = await turnFor(alice);

    const request = await fileUnhandledMessage(getAppDatabase(), turn);

    expect(request).toMatchObject({ projectKey: null, needsReview: true, status: "NEW" });
    const [classifiedEvent] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLASSIFIED"));
    expect(classifiedEvent?.data).toMatchObject({
      reviewReasons: ["PROJECT_AMBIGUOUS", "UNHANDLED"],
    });
  });

  it("does nothing when the agent filed the message, or when it is clearly not a request", async () => {
    const filed = await turnFor(bruno);
    await createRequest(getAppDatabase(), filed, {});
    const thanks = await turnFor(bruno, { classification: { type: "OTHER", confidence: 0.95 } });

    expect(await fileUnhandledMessage(getAppDatabase(), filed)).toBeUndefined();
    expect(await fileUnhandledMessage(getAppDatabase(), thanks)).toBeUndefined();
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
  });
});

const stateOf = async (messageId: string) => {
  const [message] = await getDatabase()
    .select({ handledAt: messages.handledAt, pendingReply: messages.pendingReply })
    .from(messages)
    .where(eq(messages.id, messageId));
  return message;
};

describe("giveUpReply", () => {
  it("gives to a person the request whose sender got no answer, and stops waiting for theirs", async () => {
    const turn = await turnFor(bruno);
    await requestClarification(getAppDatabase(), turn);
    await markHandled(getAppDatabase(), turn.messageId, "Sur quelle page ?");

    await giveUpReply(getAppDatabase(), turn.messageId);
    await giveUpReply(getAppDatabase(), turn.messageId);

    expect(await getDatabase().select().from(requests)).toMatchObject([
      { needsReview: true, status: "NEW" },
    ]);
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"));
    expect(asked).toMatchObject([{ messageId: turn.messageId, data: { reason: "UNPLUGGED" } }]);
    expect(await stateOf(turn.messageId)).toEqual({
      handledAt: expect.any(Date),
      pendingReply: null,
    });
  });

  it("opens again a message without a request, and leaves alone one that was answered", async () => {
    const unsent = await turnFor(bruno);
    await markHandled(getAppDatabase(), unsent.messageId, "Oui, c'est possible.");
    const answered = await turnFor(alice);
    await markHandled(getAppDatabase(), answered.messageId);

    await giveUpReply(getAppDatabase(), unsent.messageId);
    await giveUpReply(getAppDatabase(), answered.messageId);

    expect(await stateOf(unsent.messageId)).toEqual({ handledAt: null, pendingReply: null });
    expect((await stateOf(answered.messageId))?.handledAt).toBeInstanceOf(Date);
  });
});

describe("fileFailedMessage", () => {
  it("files for a person a message that no attempt filed", async () => {
    const turn = await turnFor(bruno);

    const request = await fileFailedMessage(getAppDatabase(), turn);

    expect(request).toMatchObject({ projectKey: "PORTAL", needsReview: true, status: "NEW" });
    const [classifiedEvent] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "CLASSIFIED"));
    expect(classifiedEvent?.data).toMatchObject({ reviewReasons: ["UNHANDLED"] });
  });

  it("makes the request an attempt already filed wait for a person, without a second one", async () => {
    const turn = await turnFor(bruno);
    await createRequest(getAppDatabase(), turn, {});

    const request = await fileFailedMessage(getAppDatabase(), turn);

    expect(request).toMatchObject({ reference: "REQ-0001", needsReview: true, status: "NEW" });
    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    const asked = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "REVIEW_REQUESTED"));
    expect(asked).toMatchObject([
      { actorType: "SYSTEM", messageId: turn.messageId, data: { reason: "UNHANDLED" } },
    ]);
  });

  it("no longer waits for the answer to a question that was never sent", async () => {
    const turn = await turnFor(bruno);
    await requestClarification(getAppDatabase(), turn);

    const request = await fileFailedMessage(getAppDatabase(), turn);

    expect(request).toMatchObject({ needsReview: true, status: "NEW" });
  });

  it("still waits for the answer to a question an earlier message of the request got", async () => {
    const first = await turnFor(bruno);
    await requestClarification(getAppDatabase(), first);
    const second = await turnFor(alice);
    await getDatabase()
      .update(messages)
      .set({ requestId: sql`(select id from requests)` })
      .where(eq(messages.id, second.messageId));

    const request = await fileFailedMessage(getAppDatabase(), second);

    expect(request).toMatchObject({ needsReview: true, status: "WAITING_FOR_INFO" });
  });
});

const conversationOf = async (messageId: string) => {
  const [message] = await getDatabase()
    .select({ id: messages.conversationId })
    .from(messages)
    .where(eq(messages.id, messageId));
  if (message === undefined) {
    throw new Error("The message was not stored");
  }
  return message.id;
};

const changeRequests = (values: Partial<typeof requests.$inferInsert>) =>
  getDatabase().update(requests).set(values);
const requestOf = async (messageId: string) => {
  const [message] = await getDatabase()
    .select({ number: requests.number })
    .from(messages)
    .leftJoin(requests, eq(requests.id, messages.requestId))
    .where(eq(messages.id, messageId));
  return message?.number ?? null;
};
const askedReasons = async () => {
  const asked = await getDatabase()
    .select({ data: events.data })
    .from(events)
    .where(eq(events.type, "REVIEW_REQUESTED"))
    .orderBy(asc(events.createdAt));
  return asked.map(({ data }) => data);
};

describe("a reply of an unverified visitor of the widget", () => {
  const visitor = "visiteur@example.com";
  const inWidget = (options: Parameters<typeof turnFor>[1] = {}, sender = visitor) =>
    turnFor(sender, { channel: "WIDGET", trust: "UNVERIFIED", thread: "visit", ...options });

  it.each(["FOLLOW_UP", "STATUS_REQUEST", "BUG", "OTHER"] as const)(
    "joins the request of its conversation when it is a %s",
    async (type) => {
      await createRequest(getAppDatabase(), await inWidget(), {});
      const reply = await inWidget({ classification: { type } });

      const result = await createRequest(getAppDatabase(), reply, {});
      const again = await createRequest(getAppDatabase(), reply, {});

      expect(result).toMatchObject({
        ok: true,
        value: { created: false, duplicate: true, request: { reference: "REQ-0001" } },
      });
      expect(again).toMatchObject({ value: { created: false, duplicate: false } });
      expect(await getDatabase().select().from(requests)).toHaveLength(1);
      expect(await requestOf(reply.messageId)).toBe(1);
      // It waits for a person since its first message.
      expect(await askedReasons()).toEqual([]);
    },
  );

  it("answers what the request waited for", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});
    await changeRequests({ status: "WAITING_FOR_INFO" });

    await createRequest(getAppDatabase(), await inWidget(), {});

    expect(await getDatabase().select().from(requests)).toMatchObject([{ status: "NEW" }]);
  });

  it("puts a request that was reviewed back in front of the team, once", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});
    await changeRequests({ needsReview: false, status: "IN_PROGRESS" });

    await createRequest(getAppDatabase(), await inWidget(), {});
    await createRequest(getAppDatabase(), await inWidget(), {});

    expect(await getDatabase().select().from(requests)).toMatchObject([
      { needsReview: true, status: "IN_PROGRESS" },
    ]);
    expect(await askedReasons()).toMatchObject([{ reason: "UNVERIFIED_SENDER" }]);
  });

  it("puts a request that is over back in front of the team, for that reason only", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});
    await changeRequests({ needsReview: false, status: "CLOSED" });

    await createRequest(getAppDatabase(), await inWidget(), {});

    expect(await getDatabase().select().from(requests)).toMatchObject([
      { needsReview: true, status: "CLOSED" },
    ]);
    expect(await askedReasons()).toMatchObject([{ reason: "REPLY_AFTER_CLOSING" }]);
  });

  it("joins its request when the agent did not file it, failed, or left its question", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});
    const [unhandled, failed, asked] = [await inWidget(), await inWidget(), await inWidget()];

    await fileUnhandledMessage(getAppDatabase(), unhandled);
    await fileFailedMessage(getAppDatabase(), failed);
    await forwardToTeam(getAppDatabase(), asked, { question: "Pour quand ?" });

    expect(await getDatabase().select().from(requests)).toHaveLength(1);
    expect(await askedReasons()).toMatchObject([
      { reason: "UNHANDLED" },
      { reason: "UNHANDLED" },
      { reason: "QUESTION_FOR_TEAM" },
    ]);
  });

  it("joins the latest request that its conversation created", async () => {
    const [first, second] = [await inWidget({ thread: "before" }), await inWidget()];
    await createRequest(getAppDatabase(), first, {});
    await createRequest(getAppDatabase(), second, {});
    // Two requests of one conversation, as this widget filed them before.
    await getDatabase()
      .update(messages)
      .set({ conversationId: await conversationOf(second.messageId) })
      .where(eq(messages.id, first.messageId));
    const reply = await inWidget();

    await createRequest(getAppDatabase(), reply, {});

    expect(await requestOf(reply.messageId)).toBe(2);
  });

  it("gets its own request in another conversation, even under the same address", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});

    const other = await createRequest(
      getAppDatabase(),
      await inWidget({ thread: "another visit" }),
      {},
    );

    expect(other).toMatchObject({ value: { created: true, request: { reference: "REQ-0002" } } });
  });

  it("does not reach the request of the person who signed in before", async () => {
    await createRequest(getAppDatabase(), await inWidget({ trust: "VERIFIED" }, bruno), {});

    const reply = await createRequest(getAppDatabase(), await inWidget({}, bruno), {});

    expect(reply).toMatchObject({ value: { created: true, request: { reference: "REQ-0002" } } });
  });

  it("does not reach the request of a person who signed in, filed before they were a contact", async () => {
    const signed = await inWidget({ trust: "VERIFIED", raw: { verified: true } });
    await fileFailedMessage(getAppDatabase(), signed);

    const reply = await inWidget({ raw: { verified: false } });
    await createRequest(getAppDatabase(), reply, {});
    const next = await inWidget({ raw: { verified: false } });
    await createRequest(getAppDatabase(), next, {});

    expect(await requestOf(reply.messageId)).toBe(2);
    expect(await requestOf(next.messageId)).toBe(2);
  });

  it("does not follow a message that the team moved to the request of someone else", async () => {
    const first = await inWidget();
    await createRequest(getAppDatabase(), await inWidget({ thread: "someone else" }), {});
    const [other] = await getDatabase().select({ id: requests.id }).from(requests);
    await getDatabase()
      .update(messages)
      .set({ requestId: other?.id })
      .where(eq(messages.id, first.messageId));

    const reply = await createRequest(getAppDatabase(), await inWidget(), {});

    expect(reply).toMatchObject({ value: { created: true, request: { reference: "REQ-0002" } } });
  });

  it("cannot change the request", async () => {
    await createRequest(getAppDatabase(), await inWidget(), {});

    const result = await updateRequest(getAppDatabase(), await inWidget(), {
      reference: "REQ-0001",
      changes: { title: "Autre titre" },
    });

    expect(result).toEqual({ ok: false, error: "NOT_FOUND" });
  });

  it("files a new request for an unverified email, whose thread anyone can name", async () => {
    const byEmail = { channel: "EMAIL" as const };
    await createRequest(getAppDatabase(), await inWidget(byEmail), {});

    const reply = await createRequest(getAppDatabase(), await inWidget(byEmail), {});

    expect(reply).toMatchObject({ value: { created: true, request: { reference: "REQ-0002" } } });
  });
});
