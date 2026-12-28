import { and, asc, count, eq, inArray, isNull, not, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, Transaction } from "../db/client.ts";
import { events, messages, projects, requests } from "../db/schema.ts";
import { cutText } from "../messages/inbox.ts";
import { descriptionLength } from "./commands.ts";
import { formatReference, parseReference } from "./reference.ts";
import {
  isBeyondLimit,
  isBeyondOwnLimit,
  type MessageLimit,
  reviewReasonsFor,
  waitsForMoreThanDuplicate,
} from "./review-reasons.ts";
import { type SinceSeen, sinceSeen } from "./seen.ts";
import {
  type Author,
  changeStatus,
  followStatus,
  isOpen,
  lockRequests,
  type RequestRow,
} from "./status.ts";
import {
  fail,
  type RequestView,
  type Result,
  selectRequestViews,
  succeed,
  toRequestView,
} from "./views.ts";

// The person who reviews, as recorded in the history. These operations are for the team, not for
// senders: the caller, such as the web interface, decides who may use them.
export interface Reviewer {
  contactId: string | null;
}

type MessageRow = typeof messages.$inferSelect;

const reference = z.string().regex(/^REQ-\d{1,9}$/i);

// The version of the request record. One that cannot be read counts as an old one.
const version = z.string().max(60).optional();

export const reviewRequestInput = z.object({
  reference,
  changes: z
    .object({
      type: z.enum(requests.type.enumValues).optional(),
      priority: z.enum(requests.priority.enumValues).nullable().optional(),
      projectKey: z
        .string()
        .regex(/^[A-Za-z][A-Za-z0-9]{1,9}$/)
        .nullable()
        .optional(),
      status: z.enum(requests.status.enumValues).optional(),
    })
    .default({}),
  // What the page showed. The review is refused when someone else acted on the request since, and when
  // it closes a request that got a message the person did not see.
  version,
});

export const markDuplicateInput = z.object({
  reference,
  duplicateOf: reference,
  // A request that changed since the page was opened is left as it is.
  version,
});

export const rejectDuplicateInput = z.object({
  reference,
  version,
});

export const moveMessageInput = z.object({
  reference,
  messageId: z.uuid(),
  // Null to make a new request of the message.
  to: reference.nullable(),
  version,
});

export type RejectDuplicateInput = z.infer<typeof rejectDuplicateInput>;
export type MoveMessageInput = z.infer<typeof moveMessageInput>;
export type ReviewRequestInput = z.infer<typeof reviewRequestInput>;
export type MarkDuplicateInput = z.infer<typeof markDuplicateInput>;

export interface ReviewedRequest extends RequestView {
  // The request changed since the person opened it: they have something to read.
  hasNews: boolean;
}

export interface ReviewItem {
  request: RequestView;
  // Why the request waits for a person, as recorded when it was classified.
  reasons: string[];
}

async function view(tx: Database | Transaction, requestId: string): Promise<RequestView> {
  const [row] = await selectRequestViews(tx, eq(requests.id, requestId));
  if (row === undefined) {
    throw new Error(`Request ${requestId} disappeared`);
  }
  return toRequestView(row);
}

// Requests shown on one page of the review queue.
export const reviewPageSize = 50;

export interface ReviewQueuePage {
  items: ReviewItem[];
  // Every request waiting for a person, on all pages.
  total: number;
  page: number;
}

// Requests waiting for a person, oldest first, a page at a time, with the reasons of the review. Those
// beyond a limit come last, and those of people who wrote too much themselves after the others: a flood
// hides nobody.
export async function listReviewQueue(db: Database, page = 1): Promise<ReviewQueuePage> {
  const waiting = eq(requests.needsReview, true);
  const [rows, [counted]] = await Promise.all([
    selectRequestViews(db, waiting)
      .orderBy(
        asc(isBeyondLimit),
        asc(sql`${isBeyondLimit} and ${isBeyondOwnLimit}`),
        asc(requests.createdAt),
        asc(requests.number),
      )
      .limit(reviewPageSize)
      .offset((page - 1) * reviewPageSize),
    db.select({ value: count() }).from(requests).where(waiting),
  ]);
  const reasons = await reviewReasonsFor(
    db,
    rows.map((row) => row.id),
  );
  return {
    items: rows.map((row) => ({ request: toRequestView(row), reasons: reasons.get(row.id) ?? [] })),
    total: counted?.value ?? 0,
    page,
  };
}

// A person checked the request: it leaves the queue, with the corrections they made, recorded in
// its history. When it changed since they opened it, by a message or the agent, the corrections are kept
// and the request stays in the queue: nobody checked it as it is now.
export function reviewRequest(
  db: Database,
  reviewer: Reviewer,
  input: ReviewRequestInput,
): Promise<
  Result<ReviewedRequest, "NOT_FOUND" | "PROJECT_NOT_FOUND" | "CHANGED" | "FOLLOWS_ORIGINAL">
> {
  return db.transaction(async (tx) => {
    const locked = await lockForPerson(tx, input.reference, input.version);
    if (!locked.ok) {
      return locked;
    }
    const { request, since } = locked.value;
    const isRead = since === "SAME";
    const values: Partial<RequestRow> = isRead ? { needsReview: false } : {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const { type, priority, projectKey, status } = input.changes;
    if (type !== undefined && type !== request.type) {
      values.type = type;
      changes.type = { from: request.type, to: type };
    }
    if (priority !== undefined && priority !== request.priority) {
      values.priority = priority;
      changes.priority = { from: request.priority, to: priority };
    }
    if (projectKey !== undefined) {
      const [project] =
        projectKey === null
          ? [{ id: null }]
          : await tx
              .select({ id: projects.id })
              .from(projects)
              .where(eq(projects.key, projectKey.toUpperCase()));
      if (project === undefined) {
        return fail("PROJECT_NOT_FOUND");
      }
      if (project.id !== request.projectId) {
        values.projectId = project.id;
        changes.projectKey = { from: (await view(tx, request.id)).projectKey, to: projectKey };
      }
    }
    const isMoved = status !== undefined && status !== request.status;
    if (isMoved && request.duplicateConfirmed) {
      return fail("FOLLOWS_ORIGINAL");
    }
    const hasCorrections = Object.keys(changes).length > 0;
    // Nothing is lost when all is already as they want it, such as after a double click.
    const isContradicted = since === "CHANGED" && (isMoved || hasCorrections);
    if (isContradicted || (isMoved && !isOpen(status) && !isRead)) {
      return fail("CHANGED");
    }
    if (Object.keys(values).length > 0) {
      await tx.update(requests).set(values).where(eq(requests.id, request.id));
    }
    const author = byPerson(reviewer);
    if (isMoved) {
      await changeStatus(tx, request, status, author);
    }
    const isReviewed = isRead && request.needsReview;
    if (isReviewed || hasCorrections) {
      await tx.insert(events).values({
        ...author,
        requestId: request.id,
        type: isReviewed ? "REVIEWED" : "UPDATED",
        data: { changes },
      });
    }
    const hasNews = since === "UNREAD" || (since === "CHANGED" && request.needsReview);
    return succeed({ ...(await view(tx, request.id)), hasNews });
  });
}

// The request a person acts on, locked with its duplicates, and what happened since they opened it.
async function lockForPerson(
  tx: Transaction,
  value: string,
  seen: string | undefined,
): Promise<Result<{ request: RequestRow; since: SinceSeen }, "NOT_FOUND">> {
  const number = parseReference(value);
  const locked = number === undefined ? [] : await lockRequests(tx, [number]);
  const request = locked.find((row) => row.number === number);
  if (request === undefined) {
    return fail("NOT_FOUND");
  }
  return succeed({ request, since: await sinceSeen(tx, request, seen) });
}

const byPerson = (reviewer: Reviewer): Author => ({
  actorType: "HUMAN",
  actorContactId: reviewer.contactId,
});

// A person found that the request repeats another one. It stays, with its own reference and its own
// sender, and follows the status of the original, which the team works on. It does not take its
// project: the people of this project would then read a request of someone they do not know. Every
// confirmed duplicate points straight to an original that is not itself one: the requests that pointed
// to this one now point to its original, so no chain and no loop can form.
export function markDuplicate(
  db: Database,
  reviewer: Reviewer,
  input: MarkDuplicateInput,
): Promise<
  Result<RequestView, "NOT_FOUND" | "SAME_REQUEST" | "ORIGINAL_IS_DUPLICATE" | "CHANGED">
> {
  return db.transaction(async (tx) => {
    const numbers = [parseReference(input.reference), parseReference(input.duplicateOf)];
    const locked = await lockRequests(
      tx,
      numbers.filter((number) => number !== undefined),
    );
    const [request, original] = numbers.map((number) =>
      locked.find((row) => row.number === number),
    );
    if (request === undefined || original === undefined) {
      return fail("NOT_FOUND");
    }
    if (request.id === original.id) {
      return fail("SAME_REQUEST");
    }
    // It leaves the queue and may be closed with its original: not with a message nobody saw.
    if ((await sinceSeen(tx, request, input.version)) !== "SAME") {
      return fail("CHANGED");
    }
    if (original.duplicateConfirmed) {
      return fail("ORIGINAL_IS_DUPLICATE");
    }
    const author = byPerson(reviewer);
    if (original.duplicateOfRequestId === request.id) {
      const needsReview =
        original.needsReview && (await waitsForMoreThanDuplicate(tx, original.id));
      await tx
        .update(requests)
        .set({ duplicateOfRequestId: null, needsReview })
        .where(eq(requests.id, original.id));
      await tx.insert(events).values({
        ...author,
        requestId: original.id,
        type: "UPDATED",
        data: { changes: { duplicateOf: { from: formatReference(request.number), to: null } } },
      });
    }
    const followers = locked.filter(
      (row) => row.duplicateOfRequestId === request.id && row.id !== original.id,
    );
    const confirmed = [request, ...followers.filter((row) => row.duplicateConfirmed)];
    if (followers.length > 0) {
      await tx
        .update(requests)
        .set({ duplicateOfRequestId: original.id })
        .where(
          inArray(
            requests.id,
            followers.map((row) => row.id),
          ),
        );
    }
    await tx
      .update(requests)
      .set({
        duplicateOfRequestId: original.id,
        duplicateConfirmed: true,
        needsReview: false,
      })
      .where(eq(requests.id, request.id));
    const duplicateOf = formatReference(original.number);
    const changes = { duplicateOf: { from: formatReference(request.number), to: duplicateOf } };
    await tx.insert(events).values([
      { ...author, requestId: request.id, type: "MARKED_DUPLICATE", data: { duplicateOf } },
      // Nobody checked the others: they still wait for what they waited for, such as an answer to a
      // question, or to be confirmed.
      ...followers.map(({ id }) =>
        Object.assign({ requestId: id, type: "UPDATED" as const, data: { changes } }, author),
      ),
    ]);
    // The duplicates of this request follow the original themselves from now on.
    await followStatus(tx, original, confirmed, author);
    return succeed(await view(tx, request.id));
  });
}

// A person found that the request is about another problem, even after someone confirmed the
// duplicate. A request that was over only because its original was starts again.
export function rejectDuplicate(
  db: Database,
  reviewer: Reviewer,
  input: RejectDuplicateInput,
): Promise<Result<RequestView, "NOT_FOUND" | "NOT_A_DUPLICATE" | "CHANGED">> {
  return db.transaction(async (tx) => {
    const locked = await lockForPerson(tx, input.reference, input.version);
    if (!locked.ok) {
      return locked;
    }
    const { request, since } = locked.value;
    // It may leave the queue: not with a message nobody saw.
    if (since !== "SAME") {
      return fail("CHANGED");
    }
    if (request.duplicateOfRequestId === null) {
      return fail("NOT_A_DUPLICATE");
    }
    const needsReview = request.needsReview && (await waitsForMoreThanDuplicate(tx, request.id));
    const { reference: duplicateOf } = await view(tx, request.duplicateOfRequestId);
    await tx
      .update(requests)
      .set({
        duplicateOfRequestId: null,
        duplicateConfirmed: false,
        needsReview,
      })
      .where(eq(requests.id, request.id));
    const author = byPerson(reviewer);
    await tx.insert(events).values({
      ...author,
      requestId: request.id,
      type: "DUPLICATE_REJECTED",
      data: { duplicateOf },
    });
    if (request.duplicateConfirmed && !isOpen(request.status)) {
      await changeStatus(tx, request, "NEW", author);
    }
    return succeed(await view(tx, request.id));
  });
}

const movedTitleLength = 80;

// Whether the author of a message already writes in a request: they made it, or another message of
// theirs is in it, such as one of a colleague on Slack.
async function writesIn(tx: Transaction, message: MessageRow, request: RequestRow) {
  if (message.authorContactId !== null && message.authorContactId === request.requesterContactId) {
    return true;
  }
  const others = await tx.$count(
    messages,
    and(
      eq(messages.requestId, request.id),
      eq(messages.direction, "INBOUND"),
      message.authorContactId === null
        ? and(eq(messages.sender, message.sender), isNull(messages.authorContactId))
        : eq(messages.authorContactId, message.authorContactId),
    ),
  );
  return others > 0;
}

// The request that a person makes of a message filed in the wrong one. It waits for them: only the
// text of the message is known.
async function requestFromMessage(
  tx: Transaction,
  message: MessageRow,
  source: RequestRow,
  author: Author,
): Promise<RequestRow> {
  const text = (message.subject ?? message.bodyText).trim();
  const title = cutText(text, movedTitleLength) || "Message déplacé";
  const [created] = await tx
    .insert(requests)
    .values({
      projectId: source.projectId,
      requesterContactId: message.authorContactId,
      type: "OTHER",
      title,
      description: cutText(message.bodyText, descriptionLength),
      sourceChannel: message.channel,
      needsReview: true,
    })
    .returning();
  if (created === undefined) {
    throw new Error("The request was not created");
  }
  const origin = { ...author, requestId: created.id, messageId: message.id };
  await tx.insert(events).values([
    { ...origin, type: "CREATED", data: { title } },
    { ...origin, type: "REVIEW_REQUESTED", data: { reason: "MOVED_MESSAGE" } },
  ]);
  return created;
}

// A person takes a message out of a request it is not about, to another request of the same sender
// or to a new one. The messages of two people are never mixed. Someone must look again at a request
// that was over and gets a message. Returns the request it is now in.
export function moveMessage(
  db: Database,
  reviewer: Reviewer,
  input: MoveMessageInput,
): Promise<
  Result<
    RequestView,
    | "NOT_FOUND"
    | "CHANGED"
    | "MESSAGE_NOT_FOUND"
    | "TARGET_NOT_FOUND"
    | "ONLY_MESSAGE"
    | "OTHER_PERSON"
  >
> {
  return db.transaction(async (tx) => {
    // The message before the requests, as everywhere, so two actions cannot block each other.
    const [message] = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.id, input.messageId), eq(messages.direction, "INBOUND")))
      .for("update");
    const numbers = [parseReference(input.reference), parseReference(input.to ?? "")];
    const locked = await lockRequests(
      tx,
      numbers.filter((number) => number !== undefined),
    );
    const [source, target] = numbers.map((number) => locked.find((row) => row.number === number));
    if (source === undefined) {
      return fail("NOT_FOUND");
    }
    if ((await sinceSeen(tx, source, input.version)) === "CHANGED") {
      return fail("CHANGED");
    }
    if (message === undefined || message.requestId !== source.id) {
      return fail("MESSAGE_NOT_FOUND");
    }
    if (input.to !== null && (target === undefined || target.id === source.id)) {
      return fail("TARGET_NOT_FOUND");
    }
    const received = and(eq(messages.requestId, source.id), eq(messages.direction, "INBOUND"));
    if ((await tx.$count(messages, received)) === 1) {
      return fail("ONLY_MESSAGE");
    }
    if (target !== undefined && !(await writesIn(tx, message, target))) {
      return fail("OTHER_PERSON");
    }
    const author = byPerson(reviewer);
    const into = target ?? (await requestFromMessage(tx, message, source, author));
    await tx.update(messages).set({ requestId: into.id }).where(eq(messages.id, message.id));
    await tx
      .update(requests)
      .set({ updatedAt: new Date() })
      .where(inArray(requests.id, [source.id, into.id]));
    await tx.insert(events).values({
      ...author,
      requestId: source.id,
      messageId: message.id,
      type: "MESSAGE_MOVED",
      data: { to: formatReference(into.number) },
    });
    if (target !== undefined) {
      await tx.insert(events).values({
        ...author,
        requestId: target.id,
        messageId: message.id,
        type: "MESSAGE_ADDED",
        data: { from: formatReference(source.number) },
      });
      if (!isOpen(target.status)) {
        await tx.update(requests).set({ needsReview: true }).where(eq(requests.id, target.id));
        await tx.insert(events).values({
          ...author,
          requestId: target.id,
          messageId: message.id,
          type: "REVIEW_REQUESTED",
          data: { reason: "REPLY_AFTER_CLOSING" },
        });
      }
    }
    return succeed(await view(tx, into.id));
  });
}

// Requests closed at once, so one action never holds the database for long.
export const closedAtOnce = 1000;

// The requests that only gather messages beyond a limit and wait for a person, without anything new
// since a moment. One linked to another request is left to the person: closing it would leave the
// other behind, or not follow it.
function gatheredBefore(seenAt: Date, limit: MessageLimit) {
  const other = alias(requests, "other");
  return and(
    requests.needsReview,
    eq(requests.status, "NEW"),
    isBeyondLimit,
    limit === "SENDER" ? isBeyondOwnLimit : not(isBeyondOwnLimit),
    isNull(requests.duplicateOfRequestId),
    sql`not exists (select from ${requests} ${other} where ${other.duplicateOfRequestId} = ${requests.id})`,
    sql`not exists (
      select from ${events}
      where ${events.requestId} = ${requests.id} and ${events.createdAt} > ${seenAt.toISOString()}
    )`,
  );
}

export type GatheredCounts = Record<MessageLimit, number>;

export async function countGathered(db: Database, seenAt: Date): Promise<GatheredCounts> {
  const [own, shared] = await Promise.all([
    db.$count(requests, gatheredBefore(seenAt, "SENDER")),
    db.$count(requests, gatheredBefore(seenAt, "SHARED")),
  ]);
  return { SENDER: own, SHARED: shared };
}

// After a flood, a person closes at once the requests it left at the end of the review queue: those
// of the senders proved to have written too much, or all the others, among whom may be people who did
// nothing wrong. Those that changed since the person opened the queue
// stay. Returns how many were closed.
export function closeGathered(
  db: Database,
  reviewer: Reviewer,
  seenAt: Date,
  limit: MessageLimit,
): Promise<number> {
  return db.transaction(async (tx) => {
    const locked = await tx
      .select({ id: requests.id })
      .from(requests)
      .where(gatheredBefore(seenAt, limit))
      .orderBy(asc(requests.number))
      .limit(closedAtOnce)
      .for("update");
    // Read again once locked: a message may have been added while this one waited.
    const rows = await tx
      .select({ id: requests.id, status: requests.status })
      .from(requests)
      .where(
        and(
          gatheredBefore(seenAt, limit),
          inArray(
            requests.id,
            locked.map((row) => row.id),
          ),
        ),
      );
    if (rows.length === 0) {
      return 0;
    }
    const author = byPerson(reviewer);
    await tx
      .update(requests)
      .set({ status: "CLOSED", needsReview: false })
      .where(
        inArray(
          requests.id,
          rows.map((row) => row.id),
        ),
      );
    await tx.insert(events).values(
      rows.flatMap(({ id, status }) => [
        {
          ...author,
          requestId: id,
          type: "STATUS_CHANGED" as const,
          data: { from: status, to: "CLOSED" },
        },
        { ...author, requestId: id, type: "REVIEWED" as const, data: { changes: {} } },
      ]),
    );
    return rows.length;
  });
}
