import { and, eq, type SQL, sql } from "drizzle-orm";

import type { Transaction } from "../db/client.ts";
import { events, requests } from "../db/schema.ts";
import type { RequestRow } from "./status.ts";

// How many times a person acted on the request. To be read in the same statement as the request, so
// that both show the same moment.
export const actionsOfPeople: SQL<number> = sql<number>`(
  select count(*)::int from ${events}
  where ${events.requestId} = ${requests.id} and ${events.actorType} = 'HUMAN'
)`;

// What a page shows of a request, sent back with each action: its last change, whoever made it, and
// the number of actions of people.
export const versionOf = (updatedAt: Date, actions: number): string =>
  `${updatedAt.toISOString()}/${actions}`;

// What happened to a request since a person opened it. A message or a decision of the agent leaves it
// UNREAD: the person did not see it, but nobody contradicts what they decide. CHANGED means that
// someone else acted on it.
export type SinceSeen = "SAME" | "UNREAD" | "CHANGED";

export async function sinceSeen(
  tx: Transaction,
  request: RequestRow,
  version: string | undefined,
): Promise<SinceSeen> {
  if (version === undefined) {
    return "SAME";
  }
  const [updatedAt = "", actions] = version.split("/");
  if (request.updatedAt.getTime() === Date.parse(updatedAt)) {
    return "SAME";
  }
  const current = await tx.$count(
    events,
    and(eq(events.requestId, request.id), eq(events.actorType, "HUMAN")),
  );
  return String(current) === actions ? "UNREAD" : "CHANGED";
}
