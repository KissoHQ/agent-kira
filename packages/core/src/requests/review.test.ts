import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { alice, bruno, classified, storeMessage } from "../../test/fixtures.ts";
import { contacts, events, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { unclassifiedTurn } from "./classified-turn.ts";
import {
  addMessageToRequest,
  createRequest,
  fileFailedMessage,
  fileMessageBeyondLimit,
  fileUnhandledMessage,
  forwardToTeam,
} from "./commands.ts";
import {
  listReviewQueue,
  markDuplicate,
  type Reviewer,
  reviewPageSize,
  reviewRequest,
} from "./review.ts";
import { changeRequestStatus } from "./console.ts";
import { prepareTurn } from "./turn.ts";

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

async function turnFor(sender: string, text: string) {
  const messageId = await storeMessage(getDatabase(), { sender, bodyText: text });
  return prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null });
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

  it("puts the messages of people who wrote too much after all the others", async () => {
    await fileMessageBeyondLimit(
      getAppDatabase(),
      classified(await turnFor(bruno, "Encore un message.")),
      "VERIFIED",
    );
    const later = await reviewedLater();

    const { items } = await listReviewQueue(getAppDatabase());

    expect(items[0]?.request.reference).toBe(later);
    expect(items[1]?.reasons).toContain("TOO_MANY_MESSAGES");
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
    const [seen] = await getDatabase().select({ updatedAt: requests.updatedAt }).from(requests);
    const version = seen?.updatedAt.toISOString() ?? "";
    // The agent adds a message meanwhile.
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

describe("markDuplicate", () => {
  it("closes the request and points it to the original", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();

    const result = await markDuplicate(getAppDatabase(), reviewer, {
      reference: repeated,
      duplicateOf: original,
    });

    expect(result).toMatchObject({ ok: true, value: { status: "CLOSED", needsReview: false } });
    const [first, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second?.duplicateOfRequestId).toBe(first?.id);
    const [marked] = await getDatabase()
      .select()
      .from(events)
      .where(eq(events.type, "MARKED_DUPLICATE"));
    expect(marked?.data).toEqual({ duplicateOf: original });
  });

  it("refuses an original that is itself a closed duplicate, so no loop can form", async () => {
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
    const marked = await getDatabase()
      .select({ requestId: events.requestId, data: events.data })
      .from(events)
      .where(eq(events.type, "MARKED_DUPLICATE"));
    expect(marked).toContainEqual({ requestId: third?.id, data: { duplicateOf: original } });
  });

  it("frees a duplicate that a person reopens, and still refuses a duplicate as an original", async () => {
    const original = await reviewedLater();
    const repeated = await reviewedLater();
    const other = await reviewedLater();
    await markDuplicate(getAppDatabase(), reviewer, { reference: repeated, duplicateOf: original });

    await changeRequestStatus(getAppDatabase(), reviewer, { reference: repeated, status: "NEW" });

    const [, second] = await getDatabase().select().from(requests).orderBy(requests.number);
    expect(second).toMatchObject({ status: "NEW", duplicateOfRequestId: null });
    expect(
      await markDuplicate(getAppDatabase(), reviewer, { reference: other, duplicateOf: repeated }),
    ).toMatchObject({ ok: true });
    expect(
      await markDuplicate(getAppDatabase(), reviewer, { reference: original, duplicateOf: other }),
    ).toEqual({ ok: false, error: "ORIGINAL_IS_DUPLICATE" });
  });

  it("refuses to close a request that changed since the person opened it", async () => {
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

    // One wins; the other sees a closed duplicate as its original and is refused.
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
