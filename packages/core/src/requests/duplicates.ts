import { and, eq, inArray, isNull, ne, not, or, type SQL, sql } from "drizzle-orm";

import type { DuplicateCandidate, DuplicateJudge } from "../classification/duplicate-judge.ts";
import type { Database } from "../db/client.ts";
import { events, projects, requestEmbeddings, requests } from "../db/schema.ts";
import type { Embedder } from "../knowledge/embedder.ts";
import { cutText } from "../messages/inbox.ts";
import { visibleRequests } from "./access.ts";
import { type ClassifiedTurn, isFollowUpType } from "./classified-turn.ts";
import { findConversationRequestId } from "./queries.ts";
import { formatReference, parseReference } from "./reference.ts";
import { embedRequests } from "./request-embeddings.ts";
import { isBeyondLimit } from "./review-reasons.ts";
import { isOpen, lockRequests, openStatuses } from "./status.ts";

// Requests compared with the message: the best ones by words, by spelling, which catches variants
// that share no word stem, and by meaning, which catches other words. See docs/agent.md.
const perMethod = 5;
export const maxDuplicateCandidates = 8;

// Longest text turned into a vector, as for a help article (decision 010).
const embeddedLength = 8000;

const areOpen = inArray(requests.status, [...openStatuses]);

// The open requests of a condition that are most like the message, the most similar first.
async function mostSimilar(
  db: Database,
  turn: ClassifiedTurn,
  where: SQL | undefined,
  meaning?: { vector: number[]; model: string },
): Promise<DuplicateCandidate[]> {
  const text = `${turn.classification.title}\n${turn.classification.summary}\n${turn.messageText}`;
  const words = sql`replace(plainto_tsquery('french', ${text})::text, '&', '|')::tsquery`;
  const content = sql`${requests.title} || ' ' || coalesce(${requests.summary}, '')`;
  const distance =
    meaning === undefined
      ? sql`null::float8`
      : sql`(select ${requestEmbeddings.embedding} <=> ${JSON.stringify(meaning.vector)}::vector
             from ${requestEmbeddings}
             where ${requestEmbeddings.requestId} = ${requests.id}
               and ${requestEmbeddings.embeddingModel} = ${meaning.model})`;
  const result = await db.execute<{
    number: number;
    title: string;
    summary: string | null;
    project: string | null;
  }>(sql`
    with compared as (
      select ${requests.number} as number, ${requests.title} as title,
             ${requests.summary} as summary, ${projects.key} as project,
             ts_rank(${requests.search}, ${words}) as word_score,
             similarity(unaccent(lower(${content})), unaccent(lower(${text}))) as spelling_score,
             ${distance} as distance
      from ${requests} left join ${projects} on ${projects.id} = ${requests.projectId}
      where ${and(areOpen, where)}
    ),
    ordered as (
      select *, row_number() over (order by word_score desc, number desc) as by_words,
             row_number() over (order by spelling_score desc, number desc) as by_spelling,
             row_number() over (order by distance nulls last, number desc) as by_meaning
      from compared
    ),
    -- A request that shares no word, or has no vector yet, has no rank for it.
    ranked as (
      select number, title, summary, project, by_spelling,
             case when word_score > 0 then by_words end as by_words,
             case when distance is not null then by_meaning end as by_meaning
      from ordered
    )
    select number, title, summary, project from ranked
    where least(by_words, by_spelling, by_meaning) <= ${perMethod}
    order by least(by_words, by_spelling, by_meaning), by_meaning, number desc
    limit ${maxDuplicateCandidates}
  `);
  return result.rows.map((row) => ({
    reference: formatReference(row.number),
    title: row.title,
    summary: row.summary,
    project: row.project,
  }));
}

// The open requests that the sender of the message made themselves, about its project when it is
// known. Nobody else's: the agent, and so the sender, is never told that another person reported
// the same problem.
export async function findOwnCandidates(
  db: Database,
  turn: ClassifiedTurn,
): Promise<DuplicateCandidate[]> {
  if (turn.actor.kind !== "contact") {
    return [];
  }
  return mostSimilar(
    db,
    turn,
    and(
      eq(requests.requesterContactId, turn.actor.contactId),
      visibleRequests(turn.actor),
      turn.project.status === "identified"
        ? or(eq(requests.projectId, turn.project.projectId), isNull(requests.projectId))
        : undefined,
      sql`not exists (
        select from messages m where m.id = ${turn.messageId} and m.request_id = ${requests.id}
      )`,
    ),
  );
}

// Types of messages that may be about an open request which the classifier did not name. It only reads
// the titles of the latest ones, so it may miss the one that a follow-up continues. A question about the
// status of requests is often about all of them.
const comparedTypes = new Set([
  "BUG",
  "FEATURE_REQUEST",
  "CHANGE_REQUEST",
  "EVOLUTION",
  "SUPPORT",
  "FOLLOW_UP",
]);

// Asks the model whether the message is about an open request of its sender, unless the classifier named
// one. Without candidates, the model is not called.
export async function assessDuplicate(
  db: Database,
  turn: ClassifiedTurn,
  judge: DuplicateJudge,
): Promise<ClassifiedTurn> {
  const { type } = turn.classification;
  if (turn.duplicate !== null || !comparedTypes.has(type)) {
    return turn;
  }
  // A follow-up written where its request already is needs no search.
  if (isFollowUpType(type) && (await findConversationRequestId(db, turn)) !== undefined) {
    return turn;
  }
  const candidates = await findOwnCandidates(db, turn);
  if (candidates.length === 0) {
    return turn;
  }
  const { reference, confidence } = await judge({ text: turn.messageText, candidates });
  return reference === null ? turn : { ...turn, duplicate: { reference, confidence } };
}

export interface SimilarRequestSearch {
  judge: DuplicateJudge;
  embedder: Embedder;
  // Told when the meaning of the requests cannot be compared: words and spelling still are.
  onEmbedderError: (error: unknown) => void;
}

// The request that the message created, when nothing links it to another one yet.
async function createdByMessage(db: Database, messageId: string) {
  const [created] = await db
    .select({ id: requests.id, number: requests.number, projectId: requests.projectId })
    .from(requests)
    .innerJoin(events, eq(events.requestId, requests.id))
    .where(
      and(
        eq(events.messageId, messageId),
        eq(events.type, "CREATED"),
        isNull(requests.duplicateOfRequestId),
        areOpen,
      ),
    );
  return created;
}

// Where to look for the requests about the same problem: in the project of the new one and among
// those without a project, or everywhere when it has none. Not in what a flood left, which could
// otherwise take the place of the real requests.
function comparedWith(
  turn: ClassifiedTurn,
  created: { id: string; projectId: string | null },
): SQL | undefined {
  const candidates = turn.project.status === "ambiguous" ? turn.project.candidateIds : undefined;
  const projectIds = created.projectId === null ? candidates : [created.projectId];
  return and(
    ne(requests.id, created.id),
    not(requests.duplicateConfirmed),
    not(isBeyondLimit),
    projectIds === undefined
      ? undefined
      : or(inArray(requests.projectId, projectIds), isNull(requests.projectId)),
  );
}

// Compares the request that the message created with those of everyone, and links it to the one about
// the same problem, for the team only: its sender has a request of their own, and is not told.
// It runs once the request is stored, so of two people who write at the same time, at least one
// is compared with the other. Returns the reference of the request found.
export async function linkSimilarRequest(
  db: Database,
  turn: ClassifiedTurn,
  { judge, embedder, onEmbedderError }: SimilarRequestSearch,
): Promise<string | undefined> {
  // Thanks or an advertisement kept for a person is about no problem.
  const created =
    turn.classification.type === "OTHER" ? undefined : await createdByMessage(db, turn.messageId);
  if (created === undefined) {
    return undefined;
  }
  const compared = comparedWith(turn, created);
  let meaning: { vector: number[]; model: string } | undefined;
  try {
    await embedRequests(db, embedder, and(areOpen, compared));
    const [vector] = await embedder.embed([cutText(turn.messageText, embeddedLength)], "document");
    meaning = vector && { vector, model: embedder.model };
  } catch (error) {
    onEmbedderError(error);
  }
  const candidates = await mostSimilar(db, turn, compared, meaning);
  if (candidates.length === 0) {
    return undefined;
  }
  const { reference, confidence } = await judge({ text: turn.messageText, candidates });
  if (reference === null) {
    return undefined;
  }
  return (await linkPossibleDuplicate(db, created.number, reference, confidence))
    ? reference
    : undefined;
}

// Links two requests, always the newer to the older, so two requests compared with each other at the
// same time get one link and no loop. A person of the team then confirms or rejects it.
function linkPossibleDuplicate(
  db: Database,
  createdNumber: number,
  reference: string,
  confidence: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const numbers = [createdNumber, parseReference(reference) ?? 0];
    const locked = await lockRequests(tx, numbers);
    const [older, newer] = locked.filter((row) => numbers.includes(row.number));
    if (
      older === undefined ||
      newer === undefined ||
      newer.duplicateOfRequestId !== null ||
      older.duplicateConfirmed ||
      !isOpen(older.status) ||
      !isOpen(newer.status)
    ) {
      return false;
    }
    await tx
      .update(requests)
      .set({ duplicateOfRequestId: older.id, needsReview: true })
      .where(eq(requests.id, newer.id));
    await tx.insert(events).values({
      requestId: newer.id,
      type: "REVIEW_REQUESTED",
      actorType: "AGENT",
      data: {
        reason: "POSSIBLE_DUPLICATE",
        duplicateOf: formatReference(older.number),
        confidence,
      },
    });
    return true;
  });
}
