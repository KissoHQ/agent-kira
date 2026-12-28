import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { alice, bruno, classified, storeMessage } from "../../test/fixtures.ts";
import { contacts, events, messages, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { unclassifiedTurn } from "./classified-turn.ts";
import {
  addMessageToRequest,
  createRequest,
  fileFailedMessage,
  fileMessageBeyondLimit,
  fileUnhandledMessage,
  forwardToTeam,
  requestClarification,
  updateRequest,
} from "./commands.ts";
import {
  closeGathered,
  countGathered,
  listReviewQueue,
  markDuplicate,
  moveMessage,
  rejectDuplicate,
  type Reviewer,
  reviewPageSize,
  reviewRequest,
} from "./review.ts";
import { getRequestRecord } from "./console.ts";
import { parseReference } from "./reference.ts";
import { prepareTurn, type Trust } from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

let reviewer: Reviewer;

beforeEach(async () => {
  await seedDatabase(getDatabase());
  const [chloe] = await getDatabase()
    .select({ id: contacts.id })
    .from(contacts)
    .where(eq(contacts.email, "chloe.durand@initech.example"));
  reviewer = { contactId: chloe?.id ?? null };
});

async function turnFor(sender: string, text: string, trust: Trust = "VERIFIED") {
  const messageId = await storeMessage(getDatabase(), { sender, bodyText: text });
  return prepareTurn(getAppDatabase(), { messageId, trust, channelAddress: null });
}

// A request waiting for review: Alice works on two projects and did not say which one.
async function reviewedLater(): Promise<string> {
  const request = await fileUnhandledMessage(
    getAppDatabase(),
    classified(await turnFor(alice, "Le bouton ne marche plus.")),
  );
  if (request === undefined) {
    throw new Error("The request was not filed");
  }
  return request.reference;
}

// What the page of the request sends back, as it is now.
async function versionSeen(reference: string): Promise<string> {
  const record = await getRequestRecord(getAppDatabase(), reference);
  if (record === undefined) {
    throw new Error(`${reference} not found`);
  }
  return record.version;
}

const addMessageTo = async (reference: string) =>
  addMessageToRequest(
    getAppDatabase(),
    classified(await turnFor(alice, "Où en est ma demande ?")),
    { reference },
  );

const flood = async (
  sender: string,
  limit: "SENDER" | "SHARED" = "SENDER",
  trust: Trust = "VERIFIED",
) =>
  fileMessageBeyondLimit(
    getAppDatabase(),
    classified(await turnFor(sender, "Encore un message.", trust)),
    trust,
    limit,
  );

describe("listReviewQueue", () => {
  it("lists the requests waiting for a person, oldest first, with their reasons", async () => {
    const first = await reviewedLater();
    const second = await reviewedLater();
    await createRequest(
      getAppDatabase(),
      classified(await turnFor(bruno, "Le portail plante.")),
      {},
    );

    const queue = await listReviewQueue(getAppDatabase());

    expect(queue.items.map((item) => item.request.reference)).toEqual([first, second]);
    expect(queue.items[0]?.reasons).toEqual(["PROJECT_AMBIGUOUS", "UNHANDLED"]);
    expect(queue).toMatchObject({ total: 2, page: 1 });
  });

  it("puts what is beyond a limit after the others, and the senders who wrote too much last", async () => {
    await flood(bruno);
    await flood("paul@shop.example", "SHARED");
    const later = await reviewedLater();

    const { items } = await listReviewQueue(getAppDatabase());

    expect(items.map((item) => item.request.reference)).toEqual([later, "REQ-0002", "REQ-0001"]);
    expect(items[2]?.reasons).toContain("TOO_MANY_MESSAGES");
  });

  it("adds a question passed to the team since the last review to the reasons", async () => {
    const created = await createRequest(
      getAppDatabase(),
      classified(await turnFor(bruno, "Le portail plante.")),
      {},
    );
    const reference = created.ok ? created.value.request.reference : "";
    const followUp = classified(await turnFor(bruno, "C'est pour quand ?"));
    await addMessageToRequest(getAppDatabase(), followUp, { reference });
    await forwardToTeam(getAppDatabase(), followUp, { question: "Quand est-ce prévu ?" });

    const [waiting] = (await listReviewQueue(getAppDatabase())).items;
    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: {} });

    expect(waiting).toMatchObject({ request: { reference }, reasons: ["QUESTION_FOR_TEAM"] });
    expect((await listReviewQueue(getAppDatabase())).items).toEqual([]);
  });

  it("gives every reason since the last review, and none from before it", async () => {
    const turn = classified(await turnFor(bruno, "Le portail plante. C'est pour quand ?"));
    const created = await createRequest(getAppDatabase(), turn, {});
    const reference = created.ok ? created.value.request.reference : "";
    await forwardToTeam(getAppDatabase(), turn, { question: "Quand est-ce prévu ?" });
    await fileFailedMessage(getAppDatabase(), turn);

    const [waiting] = (await listReviewQueue(getAppDatabase())).items;
    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: {} });
    const followUp = classified(await turnFor(bruno, "Toujours en panne."));
    await addMessageToRequest(getAppDatabase(), followUp, { reference });
    await fileFailedMessage(getAppDatabase(), followUp);
    const [waitingAgain] = (await listReviewQueue(getAppDatabase())).items;

    expect(waiting?.reasons).toEqual(["QUESTION_FOR_TEAM", "UNHANDLED"]);
    expect(waitingAgain?.reasons).toEqual(["UNHANDLED"]);
  });
});

describe("listReviewQueue, a page at a time", () => {
  it("shows every waiting request across pages, oldest first", async () => {
    const references: string[] = [];
    for (let index = 0; index < reviewPageSize + 1; index += 1) {
      // Filed one after the other, so their order is known.
      // oxlint-disable-next-line no-await-in-loop
      references.push(await reviewedLater());
    }

    const first = await listReviewQueue(getAppDatabase());
    const second = await listReviewQueue(getAppDatabase(), 2);

    expect(first.total).toBe(reviewPageSize + 1);
    expect(first.items).toHaveLength(reviewPageSize);
    expect(second.items.map((item) => item.request.reference)).toEqual([references.at(-1)]);
  });
});

describe("reviewRequest", () => {
  it("refuses a review made on a request that changed since the person opened it", async () => {
    const reference = await reviewedLater();
    const version = await versionSeen(reference);
    // The agent changes it meanwhile.
    await getDatabase().update(requests).set({ summary: "Nouveau message" });

    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference,
        changes: { status: "CLOSED" },
        version,
      }),
    ).toEqual({ ok: false, error: "CHANGED" });
    const [current] = await getDatabase().select().from(requests);
    expect(current?.status).toBe("NEW");
  });

  it("records who changed the status, and nothing when it stays the same", async () => {
    const reference = await reviewedLater();

    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: { status: "NEW" } });
    expect(await dataOf("STATUS_CHANGED")).toEqual([]);
    await reviewRequest(getAppDatabase(), reviewer, {
      reference,
      changes: { status: "IN_PROGRESS" },
    });

    const changes = await getDatabase()
      .select({ actor: events.actorContactId, data: events.data })
      .from(events)
      .where(eq(events.type, "STATUS_CHANGED"));
    expect(changes).toEqual([
      { actor: reviewer.contactId, data: { from: "NEW", to: "IN_PROGRESS" } },
    ]);
  });

  it("keeps what a person decided on a page opened before a message arrived", async () => {
    const reference = await reviewedLater();
    const [before] = (await listReviewQueue(getAppDatabase())).items;
    const version = await versionSeen(reference);
    await addMessageTo(reference);

    const result = await reviewRequest(getAppDatabase(), reviewer, {
      reference,
      changes: { status: "IN_PROGRESS", type: "BUG" },
      version,
    });

    // Nobody checked it with its new message: it still waits, for the same reasons.
    expect(result).toMatchObject({
      ok: true,
      value: { status: "IN_PROGRESS", type: "BUG", needsReview: true },
    });
    expect(await dataOf("REVIEWED")).toEqual([]);
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(before?.reasons);
  });

  it("does not close a request with a message the person did not see", async () => {
    const reference = await reviewedLater();
    const version = await versionSeen(reference);
    await addMessageTo(reference);
    const close = async (seen: string) =>
      reviewRequest(getAppDatabase(), reviewer, {
        reference,
        changes: { status: "CLOSED" },
        version: seen,
      });

    expect(await close(version)).toEqual({ ok: false, error: "CHANGED" });
    expect(await statuses()).toEqual(["NEW"]);
    expect(await close(await versionSeen(reference))).toMatchObject({
      ok: true,
      value: { status: "CLOSED", needsReview: false },
    });
  });

  it("sees that a colleague made of its original a duplicate of it", async () => {
    const reference = await reviewedLater();
    const other = await reviewedLater();
    await linkAsPossible(1, 2);
    const version = await versionSeen(reference);
    await markDuplicate(getAppDatabase(), reviewer, { reference: other, duplicateOf: reference });

    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference,
        changes: { status: "IN_PROGRESS" },
        version,
      }),
    ).toEqual({ ok: false, error: "CHANGED" });
    expect(await dataOf("UPDATED")).toEqual([
      { changes: { duplicateOf: { from: other, to: null } } },
    ]);
  });

  it("accepts the same change twice, such as after a double click, and records it once", async () => {
    const reference = await reviewedLater();
    const input = {
      reference,
      changes: { status: "RESOLVED" as const },
      version: await versionSeen(reference),
    };

    await reviewRequest(getAppDatabase(), reviewer, input);

    expect(await reviewRequest(getAppDatabase(), reviewer, input)).toMatchObject({
      ok: true,
      value: { status: "RESOLVED", hasNews: false },
    });
    expect(await dataOf("STATUS_CHANGED")).toHaveLength(1);
    expect(await dataOf("REVIEWED")).toHaveLength(1);
  });

  it("does not call a review the change of a request that waits for nobody", async () => {
    const reference = await reviewedLater();
    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: {} });

    await reviewRequest(getAppDatabase(), reviewer, {
      reference,
      changes: { status: "IN_PROGRESS" },
    });
    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: { type: "SUPPORT" } });

    expect(await dataOf("REVIEWED")).toHaveLength(1);
    expect(await dataOf("UPDATED")).toEqual([
      { changes: { type: { from: "BUG", to: "SUPPORT" } } },
    ]);
  });

  it("refuses to overwrite what a colleague did meanwhile, even with a message since", async () => {
    const reference = await reviewedLater();
    const version = await versionSeen(reference);
    await reviewRequest(getAppDatabase(), reviewer, { reference, changes: { status: "RESOLVED" } });
    await addMessageTo(reference);

    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference,
        changes: { status: "IN_PROGRESS" },
        version,
      }),
    ).toEqual({ ok: false, error: "CHANGED" });
    expect(await statuses()).toEqual(["RESOLVED"]);
  });

  it("takes the request out of the queue with the corrections, recorded as a person's action", async () => {
    const reference = await reviewedLater();

    const result = await reviewRequest(getAppDatabase(), reviewer, {
      reference,
      changes: { projectKey: "shop", priority: "CRITICAL", status: "IN_PROGRESS" },
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        needsReview: false,
        projectKey: "SHOP",
        priority: "CRITICAL",
        status: "IN_PROGRESS",
      },
    });
    expect((await listReviewQueue(getAppDatabase())).items).toEqual([]);
    const history = await getDatabase().select().from(events).where(eq(events.actorType, "HUMAN"));
    expect(history.map((event) => [event.type, event.actorContactId])).toEqual([
      ["STATUS_CHANGED", reviewer.contactId],
      ["REVIEWED", reviewer.contactId],
    ]);
    expect(history[1]?.data).toMatchObject({
      changes: {
        priority: { from: "HIGH", to: "CRITICAL" },
        projectKey: { from: null, to: "shop" },
      },
    });
  });

  it("refuses an unknown request or project", async () => {
    const reference = await reviewedLater();

    expect(
      await reviewRequest(getAppDatabase(), reviewer, { reference: "REQ-9999", changes: {} }),
    ).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference,
        changes: { projectKey: "NOPE" },
      }),
    ).toEqual({ ok: false, error: "PROJECT_NOT_FOUND" });
  });
});

const mark = (reference: string, duplicateOf: string) =>
  markDuplicate(getAppDatabase(), reviewer, { reference, duplicateOf });

describe("markDuplicate", () => {
  it("keeps the request open, with the status of the original it points to", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();

    const result = await markDuplicate(getAppDatabase(), reviewer, {
      reference: repeated,
      duplicateOf: original,
    });

    expect(result).toMatchObject({ ok: true, value: { status: "NEW", needsReview: false } });
    const [first, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second?.duplicateOfRequestId).toBe(first?.id);
    const [marked] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "MARKED_DUPLICATE"));
    expect(marked?.data).toEqual({ duplicateOf: original });
  });

  it("refuses an original that is itself a confirmed duplicate, so no loop can form", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();
    await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: original });

    expect(
      await markDuplicate(getAppDatabase(), reviewer, {
        reference: original,
        duplicateOf: repeated,
      }),
    ).toEqual({ ok: false, error: "ORIGINAL_IS_DUPLICATE" });
    const [first] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(first).toMatchObject({ status: "NEW", duplicateOfRequestId: null });
  });

  it("points the duplicates of a request to its original when it becomes a duplicate", async () => {
    const original = await reviewedLater();
    const middle = await reviewedLater();
    const repeated = await reviewedLater();
    await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: middle });

    await markDuplicate(getAppDatabase(), reviewer, { reference: middle, duplicateOf: original });

    const [first, second, third] = await getDatabase()
      .select()
      .from(requests)
      .orderBy(requests.number);
    expect(second?.duplicateOfRequestId).toBe(first?.id);
    expect(third?.duplicateOfRequestId).toBe(first?.id);
    const change = { changes: { duplicateOf: { from: middle, to: original } } };
    expect(await dataOf("UPDATED")).toEqual([change]);
  });

  it("keeps the reason why a duplicate waits when its original becomes a duplicate", async () => {
    const original = await reviewedLater();
    const middle = await reviewedLater();
    const turn = classified(await turnFor(bruno, "Le portail plante."));
    await createRequest(getAppDatabase(), turn, {});
    const repeated = "REQ-0003";
    await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: middle });
    await forwardToTeam(getAppDatabase(), turn, { question: "C'est pour quand ?" });

    await markDuplicate(getAppDatabase(), reviewer, { reference: middle, duplicateOf: original });
    const { items } = await listReviewQueue(getAppDatabase());
    await rejectDuplicate(getAppDatabase(), reviewer, { reference: repeated });

    expect(items.find((item) => item.request.reference === repeated)?.reasons).toEqual([
      "QUESTION_FOR_TEAM",
    ]);
    expect(
      (await getDatabase().select().from(requests).where(eq(requests.number, 3)))[0],
    ).toMatchObject({ needsReview: true, duplicateOfRequestId: null });
  });

  it("replaces a possible duplicate in the other direction", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();
    await linkAsPossible(1, 2);

    const result = await markDuplicate(getAppDatabase(), reviewer, {
      reference: repeated,
      duplicateOf: original,
    });

    expect(result.ok).toBe(true);
    expect(await linksOf()).toEqual([
      { duplicateOf: null, confirmed: false },
      { duplicateOf: 1, confirmed: true },
    ]);
  });

  it("takes the original out of the queue when it only waited to be called a duplicate", async () => {
    await createRequest(
      getAppDatabase(),
      classified(await turnFor(bruno, "Le portail plante.")),
      {},
    );
    const repeated = await reviewedLater();
    await linkAsPossible(1, 2);

    await markDuplicate(getAppDatabase(), reviewer, {
      reference: repeated,
      duplicateOf: "REQ-0001",
    });

    expect((await listReviewQueue(getAppDatabase())).total).toBe(0);
  });

  it("keeps a possible duplicate to be confirmed when its original becomes a duplicate", async () => {
    const original = await reviewedLater();
    const middle = await reviewedLater();
    await reviewedLater();
    await linkAsPossible(3, 2);

    await markDuplicate(getAppDatabase(), reviewer, { reference: middle, duplicateOf: original });

    expect((await linksOf())[2]).toEqual({ duplicateOf: 1, confirmed: false });
    expect(await dataOf("UPDATED")).toEqual([
      { changes: { duplicateOf: { from: middle, to: original } } },
    ]);
  });

  it("never gives the project of the original, whose people would read the request", async () => {
    await createRequest(
      getAppDatabase(),
      classified(await turnFor(bruno, "Le portail plante.")),
      {},
    );
    const repeated = await reviewedLater();

    expect(
      await markDuplicate(getAppDatabase(), reviewer, {
        reference: repeated,
        duplicateOf: "REQ-0001",
      }),
    ).toMatchObject({ ok: true, value: { projectKey: null } });
  });

  it.each(["IN_PROGRESS", "RESOLVED"] as const)(
    "takes at once the status of an original that is %s, with a line in its history",
    async (status) => {
      const original = await reviewedLater();
      const repeated = await reviewedLater();
      await reviewRequest(getAppDatabase(), reviewer, { reference: original, changes: { status } });

      await markDuplicate(getAppDatabase(), reviewer, {
        reference: repeated,
        duplicateOf: original,
      });

      expect(await statuses()).toEqual([status, status]);
      const change = { from: "NEW", to: status };
      expect(await dataOf("STATUS_CHANGED")).toEqual([change, change]);
    },
  );

  it("leaves no chain when two people confirm two links at the same time", async () => {
    await reviewedLater();
    await reviewedLater();
    await reviewedLater();

    // The third repeats the second, which someone else finds to repeat the first.
    await Promise.all([mark("REQ-0003", "REQ-0002"), mark("REQ-0002", "REQ-0001")]);

    const [, second, third] = await linksOf();
    expect(second).toEqual({ duplicateOf: 1, confirmed: true });
    // Refused, or linked to the first one: never to the second.
    expect(third?.duplicateOf).not.toBe(2);
  });

  it("refuses to mark a request that changed since the person opened it", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();

    expect(
      await markDuplicate(getAppDatabase(), reviewer, {
        reference: repeated,
        duplicateOf: original,
        version: new Date(0).toISOString(),
      }),
    ).toEqual({ ok: false, error: "CHANGED" });
    const [, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second?.status).toBe("NEW");
  });

  it("marks two requests against each other at the same time without blocking", async () => {
    const first = await reviewedLater();
    const second = await reviewedLater();

    const results = await Promise.all([
      markDuplicate(getAppDatabase(), reviewer, { reference: first, duplicateOf: second }),
      markDuplicate(getAppDatabase(), reviewer, { reference: second, duplicateOf: first }),
    ]);

    // One wins; the other sees a confirmed duplicate as its original and is refused.
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: "ORIGINAL_IS_DUPLICATE" },
    ]);
  });

  it("refuses a request marked as its own duplicate", async () => {
    const reference = await reviewedLater();

    expect(
      await markDuplicate(getAppDatabase(), reviewer, { reference, duplicateOf: reference }),
    ).toEqual({
      ok: false,
      error: "SAME_REQUEST",
    });
  });
});

// Links two requests by their numbers, as KIRA does when it finds the same problem.
const linkAsPossible = (repeated: number, original: number) =>
  getDatabase()
    .update(requests)
    .set({
      duplicateOfRequestId: sql`(select id from requests where number = ${original})`,
      needsReview: true,
    })
    .where(eq(requests.number, repeated));
const linksOf = async () => {
  const all = await getDatabase().select().from(requests).orderBy(requests.number);
  return all.map(({ duplicateOfRequestId, duplicateConfirmed }) => ({
    duplicateOf: all.find((row) => row.id === duplicateOfRequestId)?.number ?? null,
    confirmed: duplicateConfirmed,
  }));
};
const statuses = async () =>
  (await getDatabase().select().from(requests).orderBy(requests.number)).map((row) => row.status);
const dataOf = async (type: (typeof events.$inferSelect)["type"]) =>
  (await getDatabase().select().from(events).where(eq(events.type, type))).map((row) => row.data);

async function confirmedPair() {
  const original = await reviewedLater();
  const repeated = await reviewedLater();
  await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: original });
  return { original, repeated };
}

describe("the status of a confirmed duplicate", () => {
  it("follows its original, with a line in its own history", async () => {
    const { original } = await confirmedPair();

    await reviewRequest(getAppDatabase(), reviewer, {
      reference: original,
      changes: { status: "IN_PROGRESS" },
    });
    expect(await statuses()).toEqual(["IN_PROGRESS", "IN_PROGRESS"]);
    await reviewRequest(getAppDatabase(), reviewer, {
      reference: original,
      changes: { status: "RESOLVED" },
    });

    expect(await statuses()).toEqual(["RESOLVED", "RESOLVED"]);
    const changed = await getDatabase()
      .select({ number: requests.number, data: events.data, by: events.actorContactId })
      .from(events)
      .innerJoin(requests, eq(requests.id, events.requestId))
      .where(and(eq(events.type, "STATUS_CHANGED"), eq(requests.number, 2)))
      .orderBy(events.createdAt);
    expect(changed).toEqual([
      { number: 2, data: { from: "NEW", to: "IN_PROGRESS" }, by: reviewer.contactId },
      { number: 2, data: { from: "IN_PROGRESS", to: "RESOLVED" }, by: reviewer.contactId },
    ]);
  });

  it("never waits for its sender because a question was asked to the one of the original", async () => {
    const { original } = await confirmedPair();
    const setTo = (status: "IN_PROGRESS" | "WAITING_FOR_INFO" | "CLOSED") =>
      reviewRequest(getAppDatabase(), reviewer, { reference: original, changes: { status } });

    await setTo("IN_PROGRESS");
    await setTo("WAITING_FOR_INFO");
    expect(await statuses()).toEqual(["WAITING_FOR_INFO", "IN_PROGRESS"]);
    await setTo("CLOSED");
    await setTo("WAITING_FOR_INFO");
    expect(await statuses()).toEqual(["WAITING_FOR_INFO", "NEW"]);
  });

  it("is not changed apart from its original", async () => {
    const { repeated } = await confirmedPair();
    const refused = { ok: false, error: "FOLLOWS_ORIGINAL" };

    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference: repeated,
        changes: { status: "CLOSED" },
      }),
    ).toEqual(refused);
    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference: repeated,
        changes: { status: "CLOSED", type: "BUG" },
      }),
    ).toEqual(refused);
    expect(await statuses()).toEqual(["NEW", "NEW"]);
    expect(
      await reviewRequest(getAppDatabase(), reviewer, {
        reference: repeated,
        changes: { status: "NEW", type: "BUG" },
      }),
    ).toMatchObject({ ok: true, value: { type: "BUG" } });
  });
});

describe("rejectDuplicate", () => {
  it("removes the link and the reason, and keeps the other reasons to review", async () => {
    await reviewedLater();
    const waiting = await reviewedLater();
    await linkAsPossible(2, 1);
    await getDatabase()
      .insert(events)
      .values({
        requestId: sql`(select id from requests where number = 2)`,
        type: "REVIEW_REQUESTED",
        actorType: "AGENT",
        data: { reason: "POSSIBLE_DUPLICATE" },
      });
    const reasonsOf = async () =>
      (await listReviewQueue(getAppDatabase())).items.find(
        (item) => item.request.reference === waiting,
      )?.reasons;
    expect(await reasonsOf()).toContain("POSSIBLE_DUPLICATE");

    const result = await rejectDuplicate(getAppDatabase(), reviewer, { reference: waiting });

    expect(result).toMatchObject({ ok: true, value: { needsReview: true } });
    expect(await reasonsOf()).toEqual(["PROJECT_AMBIGUOUS", "UNHANDLED"]);
    expect((await linksOf())[1]).toEqual({ duplicateOf: null, confirmed: false });
    expect(await dataOf("DUPLICATE_REJECTED")).toEqual([{ duplicateOf: "REQ-0001" }]);
  });

  it("takes out of the queue a request that only waited for this decision", async () => {
    await reviewedLater();
    const created = await createRequest(
      getAppDatabase(),
      classified(await turnFor(bruno, "Le portail plante.")),
      {},
    );
    await linkAsPossible(2, 1);

    expect(
      await rejectDuplicate(getAppDatabase(), reviewer, {
        reference: created.ok ? created.value.request.reference : "",
      }),
    ).toMatchObject({ ok: true, value: { needsReview: false } });
  });

  it("keeps in the queue a request the agent changed or asked a question about", async () => {
    await reviewedLater();
    const turn = classified(await turnFor(bruno, "Le portail plante."));
    await createRequest(getAppDatabase(), turn, {});
    await linkAsPossible(2, 1);
    const reference = "REQ-0002";
    await updateRequest(getAppDatabase(), turn, { reference, changes: { priority: "LOW" } });
    await requestClarification(getAppDatabase(), turn);

    expect(await rejectDuplicate(getAppDatabase(), reviewer, { reference })).toMatchObject({
      ok: true,
      value: { needsReview: true },
    });
    const { items } = await listReviewQueue(getAppDatabase());
    expect(items.find((item) => item.request.reference === reference)?.reasons).toEqual([
      "CHANGED_BY_AGENT",
      "QUESTION_TO_SENDER",
    ]);
  });

  it("starts again a request that was over only because its original was", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();
    await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: original });
    await reviewRequest(getAppDatabase(), reviewer, {
      reference: original,
      changes: { status: "RESOLVED" },
    });

    await rejectDuplicate(getAppDatabase(), reviewer, { reference: repeated });

    expect(await statuses()).toEqual(["RESOLVED", "NEW"]);
    expect((await linksOf())[1]).toEqual({ duplicateOf: null, confirmed: false });
  });

  it("refuses to take out of the queue a request with a message nobody saw", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();
    await linkAsPossible(2, 1);
    const version = await versionSeen(repeated);
    await addMessageTo(repeated);

    expect(
      await rejectDuplicate(getAppDatabase(), reviewer, { reference: repeated, version }),
    ).toEqual({ ok: false, error: "CHANGED" });
    const input = { reference: repeated, duplicateOf: original, version };
    expect(await markDuplicate(getAppDatabase(), reviewer, input)).toEqual({
      ok: false,
      error: "CHANGED",
    });
    expect((await linksOf())[1]).toEqual({ duplicateOf: 1, confirmed: false });
  });

  it("refuses a request that repeats no other, or that changed meanwhile", async () => {
    const reference = await reviewedLater();

    expect(await rejectDuplicate(getAppDatabase(), reviewer, { reference })).toEqual({
      ok: false,
      error: "NOT_A_DUPLICATE",
    });
    const version = new Date(0).toISOString();
    expect(await rejectDuplicate(getAppDatabase(), reviewer, { reference, version })).toEqual({
      ok: false,
      error: "CHANGED",
    });
  });
});

// A request of a person, with a second message about something else.
async function requestWithTwo(sender = bruno, trust: Trust = "VERIFIED") {
  const first = await createRequest(
    getAppDatabase(),
    classified(await turnFor(sender, "Le portail plante.", trust)),
    {},
  );
  const reference = first.ok ? first.value.request.reference : "";
  const misplaced = classified(await turnFor(sender, "Et la facture de mai est fausse.", trust));
  await getDatabase()
    .update(messages)
    .set({
      requestId: sql`(select id from requests where number = ${parseReference(reference)})`,
    })
    .where(eq(messages.id, misplaced.messageId));
  return { reference, messageId: misplaced.messageId };
}

const requestOf = async (messageId: string) => {
  const [row] = await getDatabase()
    .select({ number: requests.number })
    .from(messages)
    .innerJoin(requests, eq(requests.id, messages.requestId))
    .where(eq(messages.id, messageId));
  return row?.number;
};

const move = (input: { reference: string; messageId: string; to: string | null }) =>
  moveMessage(getAppDatabase(), reviewer, input);

describe("moveMessage", () => {
  it("makes a new request of a message, for a person to complete", async () => {
    const { reference, messageId } = await requestWithTwo();

    const result = await moveMessage(getAppDatabase(), reviewer, {
      reference,
      messageId,
      to: null,
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        reference: "REQ-0002",
        title: "Et la facture de mai est fausse.",
        projectKey: "PORTAL",
        needsReview: true,
      },
    });
    expect(await requestOf(messageId)).toBe(2);
    const [, created] = await getDatabase().select().from(requests).orderBy(requests.number);
    const [contact] = await getDatabase()
      .select({ id: contacts.id })
      .from(contacts)
      .where(eq(contacts.email, bruno));
    expect(created?.requesterContactId).toBe(contact?.id);
    expect(await dataOf("MESSAGE_MOVED")).toEqual([{ to: "REQ-0002" }]);
    expect((await listReviewQueue(getAppDatabase())).items[0]?.reasons).toEqual(["MOVED_MESSAGE"]);
  });

  it("moves a message to another request of the same person", async () => {
    const { reference, messageId } = await requestWithTwo();
    const other = await requestWithTwo();

    expect(
      await moveMessage(getAppDatabase(), reviewer, { reference, messageId, to: other.reference }),
    ).toMatchObject({ ok: true, value: { reference: other.reference } });
    expect(await requestOf(messageId)).toBe(2);
    expect(await dataOf("MESSAGE_ADDED")).toContainEqual({ from: reference });
  });

  it("moves the message of a stranger to another request of the same address only", async () => {
    const eve = "eve@evil.example";
    const { reference, messageId } = await requestWithTwo(eve, "UNVERIFIED");
    const ofEve = await requestWithTwo(eve, "UNVERIFIED");
    const ofPaul = await requestWithTwo("paul@shop.example", "UNVERIFIED");

    expect(await move({ reference, messageId, to: ofPaul.reference })).toEqual({
      ok: false,
      error: "OTHER_PERSON",
    });
    expect(await move({ reference, messageId, to: ofEve.reference })).toMatchObject({ ok: true });
  });

  it("moves a message to the request of a colleague in which its author already writes", async () => {
    const { reference, messageId } = await requestWithTwo();
    const ofAlice = await reviewedLater();
    expect(await move({ reference, messageId, to: ofAlice })).toMatchObject({ ok: false });
    const joined = await turnFor(bruno, "Moi aussi.");
    await getDatabase()
      .update(messages)
      .set({ requestId: sql`(select id from requests where number = 2)` })
      .where(eq(messages.id, joined.messageId));

    expect(await move({ reference, messageId, to: ofAlice })).toMatchObject({ ok: true });
  });

  it("moves a message even when another one arrived since the page was opened", async () => {
    const { reference, messageId } = await requestWithTwo();
    const version = await versionSeen(reference);
    const more = classified(await turnFor(bruno, "Encore un détail."));
    await addMessageToRequest(getAppDatabase(), more, { reference });

    const input = { reference, messageId, to: null, version };
    expect(await moveMessage(getAppDatabase(), reviewer, input)).toMatchObject({ ok: true });
  });

  it("puts back in front of the team a request that was over and gets a message", async () => {
    const { reference, messageId } = await requestWithTwo();
    const other = await requestWithTwo();
    const closing = { reference: other.reference, changes: { status: "CLOSED" } } as const;
    await reviewRequest(getAppDatabase(), reviewer, closing);

    expect(await move({ reference, messageId, to: other.reference })).toMatchObject({
      ok: true,
      value: { status: "CLOSED", needsReview: true },
    });
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(["REPLY_AFTER_CLOSING"]);
  });

  it("never mixes two people, and never empties a request", async () => {
    const { reference, messageId } = await requestWithTwo();
    const ofAlice = await reviewedLater();
    const [only] = await getDatabase()
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.sender, alice));

    expect(await move({ reference, messageId, to: ofAlice })).toEqual({
      ok: false,
      error: "OTHER_PERSON",
    });
    expect(await move({ reference: ofAlice, messageId: only?.id ?? "", to: null })).toEqual({
      ok: false,
      error: "ONLY_MESSAGE",
    });
    expect(await move({ reference: ofAlice, messageId, to: null })).toEqual({
      ok: false,
      error: "MESSAGE_NOT_FOUND",
    });
    expect(await move({ reference, messageId, to: "REQ-9999" })).toEqual({
      ok: false,
      error: "TARGET_NOT_FOUND",
    });
    expect(await requestOf(messageId)).toBe(1);
  });
});

const seenNow = () => new Date();

describe("closeGathered", () => {
  it("closes at once what the senders who wrote too much left, and nothing else", async () => {
    await flood("eve@evil.example");
    await flood("mallory@evil.example");
    await reviewedLater();
    expect(await countGathered(getAppDatabase(), seenNow())).toEqual({ SENDER: 2, SHARED: 0 });

    expect(await closeGathered(getAppDatabase(), reviewer, seenNow(), "SENDER")).toBe(2);

    expect(await statuses()).toEqual(["CLOSED", "CLOSED", "NEW"]);
    expect((await listReviewQueue(getAppDatabase())).total).toBe(1);
    expect(await dataOf("STATUS_CHANGED")).toHaveLength(2);
    expect(await countGathered(getAppDatabase(), seenNow())).toEqual({ SENDER: 0, SHARED: 0 });
  });

  it("keeps apart someone who wrote once while a shared limit was reached", async () => {
    await flood("eve@evil.example");
    await flood("paul@shop.example", "SHARED");
    expect(await countGathered(getAppDatabase(), seenNow())).toEqual({ SENDER: 1, SHARED: 1 });

    await closeGathered(getAppDatabase(), reviewer, seenNow(), "SENDER");
    expect(await statuses()).toEqual(["CLOSED", "NEW"]);

    await closeGathered(getAppDatabase(), reviewer, seenNow(), "SHARED");
    expect(await statuses()).toEqual(["CLOSED", "CLOSED"]);
  });

  it("keeps apart a client under whose address someone else wrote too much", async () => {
    await flood("paul@shop.example", "SHARED", "UNVERIFIED");
    await flood("paul@shop.example", "SENDER", "UNVERIFIED");

    expect(await countGathered(getAppDatabase(), seenNow())).toEqual({ SENDER: 0, SHARED: 1 });
  });

  it("keeps a request that gets a message while the others are being closed", async () => {
    await flood("eve@evil.example");
    const isAdded = Promise.withResolvers<undefined>();
    const isOver = Promise.withResolvers<undefined>();
    // The message is stored, and not committed yet, when the person closes the requests.
    const adding = getDatabase().transaction(async (tx) => {
      const [request] = await tx.select().from(requests).for("update");
      isAdded.resolve(undefined);
      await isOver.promise;
      await tx.execute(sql`
        insert into events (request_id, type, actor_type, data, created_at)
        values (${request?.id}, 'MESSAGE_ADDED', 'AGENT', '{}', clock_timestamp())
      `);
    });
    await isAdded.promise;
    const closing = closeGathered(getAppDatabase(), reviewer, seenNow(), "SENDER");
    await vi.waitFor(async () => {
      const { rows } = await getDatabase().execute(
        sql`select from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
      );
      expect(rows).toHaveLength(1);
    }, 5000);
    isOver.resolve(undefined);
    await adding;

    expect(await closing).toBe(0);
    expect(await statuses()).toEqual(["NEW"]);
  });

  it("keeps a request that got a message the person did not see", async () => {
    await flood("eve@evil.example");
    const seenAt = new Date();
    await flood("eve@evil.example");

    expect(await closeGathered(getAppDatabase(), reviewer, seenAt, "SENDER")).toBe(0);
    expect(await statuses()).toEqual(["NEW"]);
  });

  it("keeps a request that a person started, or that got a message the agent read", async () => {
    await flood("eve@evil.example");
    await flood(bruno);
    await getDatabase()
      .update(requests)
      .set({ status: "IN_PROGRESS" })
      .where(eq(requests.number, 1));
    const read = classified(await turnFor(bruno, "Le portail plante."));
    await addMessageToRequest(getAppDatabase(), read, { reference: "REQ-0002" });

    expect(await closeGathered(getAppDatabase(), reviewer, seenNow(), "SENDER")).toBe(0);
    expect(await statuses()).toEqual(["IN_PROGRESS", "NEW"]);
  });

  it("keeps a request linked to another one, in either direction", async () => {
    await flood("eve@evil.example");
    await flood("mallory@evil.example");
    const real = await reviewedLater();
    await markDuplicate(getAppDatabase(), reviewer, { reference: real, duplicateOf: "REQ-0001" });
    await linkAsPossible(2, 3);

    expect(await closeGathered(getAppDatabase(), reviewer, seenNow(), "SENDER")).toBe(0);
    expect(await statuses()).toEqual(["NEW", "NEW", "NEW"]);
  });
});

describe("unclassified messages", () => {
  it("files a message the model could not classify, for a person, as OTHER with no confidence", async () => {
    const turn = await turnFor(bruno, "Le portail plante.");

    const request = await fileUnhandledMessage(
      getAppDatabase(),
      await unclassifiedTurn(getAppDatabase(), turn),
    );

    expect(request).toMatchObject({
      type: "OTHER",
      needsReview: true,
      projectKey: "PORTAL",
      title: "Le portail plante.",
    });
    const [item] = (await listReviewQueue(getAppDatabase())).items;
    expect(item?.reasons).toEqual(["LOW_CONFIDENCE", "UNHANDLED"]);
  });
});
