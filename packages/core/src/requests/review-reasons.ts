import { and, asc, desc, eq, inArray, isNotNull, not, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, Transaction } from "../db/client.ts";
import { events, requests } from "../db/schema.ts";
import { withoutContacts } from "../links.ts";
import { type RequestView, type RequestViewRow, toRequestView } from "./views.ts";

// Whether a request only holds messages beyond the limit: nothing happened to it since, neither a
// message that the agent read nor an action of a person.
export const isBeyondLimit = sql<boolean>`(exists (
  select from ${events}
  where ${events.requestId} = ${requests.id} and ${events.type} = 'CLASSIFIED'
    and ${events.data} @> '{"reviewReasons": ["TOO_MANY_MESSAGES"]}'
) and not exists (
  select from ${events}
  where ${events.requestId} = ${requests.id} and ${events.type} not in ('CREATED', 'CLASSIFIED')
    and not ${events.data} @> '{"reason": "TOO_MANY_MESSAGES"}'
))`;

// The limit that a message went over: the one of its sender, who wrote too much, or one that they
// share with others, who may have used it all.
export type MessageLimit = "SENDER" | "SHARED";

// Whether the sender of a request is proved to have written too much. Anyone can write under an address
// that nothing proves, and use up the limit of its owner.
export const isBeyondOwnLimit = sql<boolean>`(exists (
  select from ${events}
  where ${events.requestId} = ${requests.id} and ${events.data} @> '{"limit": "SENDER"}'
) and exists (
  select from ${events}
  where ${events.requestId} = ${requests.id} and ${events.type} = 'CLASSIFIED'
    and ${events.data} @> '{"trust": "VERIFIED"}'
))`;

const classifiedData = z
  .object({ reviewReasons: z.array(z.string()).default([]) })
  .catch({ reviewReasons: [] });

// Events that asked for a review before their reason was recorded all passed a question to the team.
const reviewRequestedData = z.object({ reason: z.string() }).catch({ reason: "QUESTION_FOR_TEAM" });

const checkedTypes = new Set(["REVIEWED", "MARKED_DUPLICATE"]);

function reasonAsked(event: { type: string; data: unknown }): string {
  if (event.type === "CLARIFICATION_REQUESTED") {
    return "QUESTION_TO_SENDER";
  }
  return event.type === "UPDATED"
    ? "CHANGED_BY_AGENT"
    : reviewRequestedData.parse(event.data).reason;
}

interface Reasons {
  // Those of its classification, when nobody checked the request since.
  classified: string[];
  // Those of what happened since the last time someone checked it.
  asked: string[];
  isPossibleDuplicate: boolean;
}

// Three queries for all the requests, one after the other: they can run in a transaction.
async function collectReasons(
  db: Database | Transaction,
  requestIds: string[],
): Promise<Map<string, Reasons>> {
  if (requestIds.length === 0) {
    return new Map();
  }
  const classified = await db
    .selectDistinctOn([events.requestId], { requestId: events.requestId, data: events.data })
    .from(events)
    .where(and(inArray(events.requestId, requestIds), eq(events.type, "CLASSIFIED")))
    .orderBy(events.requestId, desc(events.createdAt), desc(events.id));
  const reviews = await db
    .select({ requestId: events.requestId, type: events.type, data: events.data })
    .from(events)
    .where(
      and(
        inArray(events.requestId, requestIds),
        or(
          inArray(events.type, [
            "REVIEW_REQUESTED",
            "CLARIFICATION_REQUESTED",
            "REVIEWED",
            "MARKED_DUPLICATE",
          ]),
          and(eq(events.type, "UPDATED"), eq(events.actorType, "AGENT")),
        ),
      ),
    )
    .orderBy(asc(events.createdAt), asc(events.id));
  const possibleDuplicates = await db
    .select({ id: requests.id })
    .from(requests)
    .where(
      and(
        inArray(requests.id, requestIds),
        isNotNull(requests.duplicateOfRequestId),
        not(requests.duplicateConfirmed),
      ),
    );
  return new Map(
    requestIds.map((id) => {
      const ofRequest = reviews.filter((row) => row.requestId === id);
      const lastCheck = ofRequest.findLastIndex((row) => checkedTypes.has(row.type));
      const data = classified.find((row) => row.requestId === id)?.data ?? {};
      return [
        id,
        {
          classified: lastCheck === -1 ? classifiedData.parse(data).reviewReasons : [],
          asked: ofRequest.slice(lastCheck + 1).map(reasonAsked),
          isPossibleDuplicate: possibleDuplicates.some((row) => row.id === id),
        },
      ];
    }),
  );
}

const isNotDuplicateReason = (reason: string) => reason !== "POSSIBLE_DUPLICATE";

// Why each request was sent to a person, since the last time someone checked it.
export async function reviewReasonsFor(
  db: Database | Transaction,
  requestIds: string[],
): Promise<Map<string, string[]>> {
  const collected = await collectReasons(db, requestIds);
  return new Map(
    [...collected].map(([id, { classified, asked, isPossibleDuplicate }]) => {
      const reasons = [...new Set([...classified, ...asked])];
      return [id, isPossibleDuplicate ? reasons : reasons.filter(isNotDuplicateReason)];
    }),
  );
}

export async function reviewReasonsOf(
  db: Database | Transaction,
  requestId: string,
): Promise<string[]> {
  return (await reviewReasonsFor(db, [requestId])).get(requestId) ?? [];
}

// Whether a request still waits for a person once nobody asks whether it is a duplicate.
export async function waitsForMoreThanDuplicate(
  tx: Transaction,
  requestId: string,
): Promise<boolean> {
  return (await reviewReasonsOf(tx, requestId)).some(isNotDuplicateReason);
}

// The requests as their senders may know them. One that waits for a person only because the server
// found that someone else reported the same problem does not look like it waits: the sender would
// learn that something was found.
export async function toSenderViews(
  db: Database | Transaction,
  rows: RequestViewRow[],
): Promise<RequestView[]> {
  const waiting = rows.filter((row) => row.needsReview).map((row) => row.id);
  const collected = await collectReasons(db, waiting);
  return rows.map((row) => {
    const { classified = [], asked = [] } = collected.get(row.id) ?? {};
    const isOnlyLinked =
      classified.length === 0 && asked.length > 0 && !asked.some(isNotDuplicateReason);
    const view = toRequestView(row);
    return {
      ...view,
      title: withoutContacts(view.title),
      needsReview: row.needsReview && !isOnlyLinked,
    };
  });
}
