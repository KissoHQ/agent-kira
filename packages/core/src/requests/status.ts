import { and, asc, eq, inArray, or } from "drizzle-orm";

import type { Transaction } from "../db/client.ts";
import { events, requests } from "../db/schema.ts";

export type RequestRow = typeof requests.$inferSelect;
export type RequestStatus = RequestRow["status"];

// Statuses of a request that a new message about the same problem can still join.
export const openStatuses = ["NEW", "IN_PROGRESS", "WAITING_FOR_INFO"] as const;

export const isOpen = (status: RequestStatus): boolean =>
  (openStatuses as readonly RequestStatus[]).includes(status);

// Who changes a request, as its history records it.
export type Author = Pick<
  typeof events.$inferInsert,
  "actorType" | "actorContactId" | "channel" | "messageId"
>;

// Locks the requests with these numbers and their duplicates in one statement, in the order of their
// numbers, so two people who change them at the same time wait for one another instead of blocking
// each other. They are read again once locked: while this one waited, the other person may have
// linked a duplicate that the first reading does not show.
export async function lockRequests(tx: Transaction, numbers: number[]): Promise<RequestRow[]> {
  await selectForUpdate(tx, numbers);
  return selectForUpdate(tx, numbers);
}

function selectForUpdate(tx: Transaction, numbers: number[]): Promise<RequestRow[]> {
  const named = tx
    .select({ id: requests.id })
    .from(requests)
    .where(inArray(requests.number, numbers));
  return tx
    .select()
    .from(requests)
    .where(or(inArray(requests.number, numbers), inArray(requests.duplicateOfRequestId, named)))
    .orderBy(asc(requests.number))
    .for("update");
}

// The status of a confirmed duplicate, given the one of its original. A question asked to the sender
// of the original is not one for the sender of the duplicate, who is never told to answer it.
export function followedStatus(original: RequestStatus, own: RequestStatus): RequestStatus {
  if (original !== "WAITING_FOR_INFO") {
    return original;
  }
  return isOpen(own) ? own : "NEW";
}

interface StatusChange {
  id: string;
  from: RequestStatus;
  to: RequestStatus;
}

async function applyChanges(tx: Transaction, asked: StatusChange[], author: Author): Promise<void> {
  const changes = asked.filter((change) => change.from !== change.to);
  const setTo = (status: RequestStatus) => {
    const ids = changes.filter((change) => change.to === status).map((change) => change.id);
    return ids.length === 0
      ? undefined
      : tx.update(requests).set({ status }).where(inArray(requests.id, ids));
  };
  for (const status of new Set(changes.map((change) => change.to))) {
    // The connection of a transaction runs one query at a time.
    // oxlint-disable-next-line no-await-in-loop
    await setTo(status);
  }
  if (changes.length > 0) {
    await tx
      .insert(events)
      .values(
        changes.map(({ id, from, to }) =>
          Object.assign(
            { requestId: id, type: "STATUS_CHANGED" as const, data: { from, to } },
            author,
          ),
        ),
      );
  }
}

type StatusOf = Pick<RequestRow, "id" | "status">;

const following = (original: RequestStatus, followers: StatusOf[]): StatusChange[] =>
  followers.map(({ id, status }) => ({ id, from: status, to: followedStatus(original, status) }));

// Gives to confirmed duplicates the status that follows from the one of their original.
export function followStatus(
  tx: Transaction,
  original: StatusOf,
  followers: StatusOf[],
  author: Author,
): Promise<void> {
  return applyChanges(tx, following(original.status, followers), author);
}

// Changes the status of one request alone, such as when its sender writes: what one person writes
// changes nothing for the others who reported the same problem.
export function changeOwnStatus(
  tx: Transaction,
  request: StatusOf,
  to: RequestStatus,
  author: Author,
): Promise<void> {
  return applyChanges(tx, [{ id: request.id, from: request.status, to }], author);
}

// The team changes the status of a request, and so the one of its confirmed duplicates, each with its
// history.
export async function changeStatus(
  tx: Transaction,
  request: StatusOf,
  to: RequestStatus,
  author: Author,
): Promise<void> {
  const followers = await tx
    .select({ id: requests.id, status: requests.status })
    .from(requests)
    .where(and(eq(requests.duplicateOfRequestId, request.id), requests.duplicateConfirmed))
    .orderBy(asc(requests.number))
    .for("update");
  await applyChanges(
    tx,
    [{ id: request.id, from: request.status, to }, ...following(to, followers)],
    author,
  );
}
