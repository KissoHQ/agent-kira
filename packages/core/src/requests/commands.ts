import { and, count, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, Transaction } from "../db/client.ts";
import { events, messages, projects, requests } from "../db/schema.ts";
import { cutText } from "../messages/inbox.ts";
import { visibleRequests, worksOnProject } from "./access.ts";
import {
  type ClassifiedTurn,
  followedReference,
  isFollowUpType,
  isNotARequest,
  type ReviewReason,
  reviewReasons,
} from "./classified-turn.ts";
import type {
  CreateRequestInput,
  ForwardToTeamInput,
  RequestReferenceInput,
  UpdateRequestInput,
} from "./inputs.ts";
import { findConversationRequestId } from "./queries.ts";
import { parseReference } from "./reference.ts";
import {
  isBeyondLimit,
  type MessageLimit,
  reviewReasonsOf,
  toSenderViews,
} from "./review-reasons.ts";
import {
  changeOwnStatus,
  followedStatus,
  isOpen,
  openStatuses,
  type RequestRow,
  type RequestStatus,
} from "./status.ts";
import { assignableProjectIds, type Trust, type Turn } from "./turn.ts";
import { fail, type RequestView, type Result, selectRequestViews, succeed } from "./views.ts";

// Locks the message being handled, so two attempts to handle it cannot both file a request. A
// message closed meanwhile, such as one erased at the request of its sender while the agent read
// it, is refused: the agent must not write its text into a request again.
async function lockTurnMessage(tx: Transaction, turn: Turn) {
  const message = await lockMessage(tx, turn.messageId);
  if (message === undefined) {
    throw new Error(`Message ${turn.messageId} must be stored before the agent handles it`);
  }
  if (message.handledAt !== null) {
    throw new Error(`Message ${turn.messageId} was closed while the agent handled it`);
  }
  return message;
}

async function lockMessage(tx: Transaction, messageId: string) {
  const [message] = await tx
    .select({
      id: messages.id,
      channel: messages.channel,
      requestId: messages.requestId,
      handledAt: messages.handledAt,
      sender: messages.sender,
      conversationId: messages.conversationId,
      pendingReply: messages.pendingReply,
    })
    .from(messages)
    .where(eq(messages.id, messageId))
    .for("update");
  return message;
}

async function findProjectId(tx: Transaction, key: string): Promise<string | undefined> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.key, key.toUpperCase()));
  return project?.id;
}

async function loadView(tx: Transaction, requestId: string): Promise<RequestView> {
  const rows = await selectRequestViews(tx, eq(requests.id, requestId));
  const [view] = await toSenderViews(tx, rows);
  if (view === undefined) {
    throw new Error(`Request ${requestId} disappeared during the transaction`);
  }
  return view;
}

// Finds a request the actor may reach, by reference, and locks it for the update that follows.
async function lockVisibleRequest(tx: Transaction, turn: Turn, reference: string) {
  const requestNumber = parseReference(reference);
  if (requestNumber === undefined) {
    return undefined;
  }
  const [request] = await tx
    .select()
    .from(requests)
    .where(and(eq(requests.number, requestNumber), visibleRequests(turn.actor)))
    .for("update");
  return request;
}

// Longest description stored, matching what the request operations accept.
export const descriptionLength = 10_000;

// How many times the agent may ask the sender for details on one request. After that, a person
// takes over, so the agent cannot keep a sender in a loop of questions.
export const maxClarifications = 2;

export interface CreatedRequest {
  request: RequestView;
  // False when the message had already been filed: the existing request is returned instead.
  created: boolean;
  // True when the message was added to an existing request about the same problem.
  duplicate: boolean;
}

type TurnMessage = Awaited<ReturnType<typeof lockTurnMessage>>;
const isRequester = (turn: Turn, request: RequestRow): boolean =>
  turn.actor.kind === "contact" && turn.actor.contactId === request.requesterContactId;

// Files the message in an existing request. The request moves up in the lists sorted by last
// activity. When it was closed, a person must look at it again: the sender came back about something
// the team thought was over.
async function joinRequest(
  tx: Transaction,
  message: TurnMessage,
  request: RequestRow,
  data: Record<string, unknown> = {},
): Promise<void> {
  const cameBack = !isOpen(request.status);
  await tx.update(messages).set({ requestId: request.id }).where(eq(messages.id, message.id));
  await tx
    .update(requests)
    .set({ updatedAt: new Date(), ...(cameBack ? { needsReview: true } : {}) })
    .where(eq(requests.id, request.id));
  const origin = { requestId: request.id, channel: message.channel, messageId: message.id };
  await tx.insert(events).values({ ...origin, type: "MESSAGE_ADDED", actorType: "AGENT", data });
  if (cameBack) {
    await tx.insert(events).values({
      ...origin,
      type: "REVIEW_REQUESTED",
      actorType: "SYSTEM",
      data: { reason: "REPLY_AFTER_CLOSING" },
    });
  }
}

// The request that a reply of an unverified visitor of the widget belongs to: the latest one that this
// conversation created. Only the browser that started a conversation can write in it, unlike an email
// thread, which anyone can name. The request of a person who signed in is theirs alone, even before they
// are a contact: a reply that is not signed does not reach it.
async function lockVisitorRequest(tx: Transaction, turn: Turn, message: TurnMessage) {
  if (turn.actor.kind !== "anonymous" || message.channel !== "WIDGET") {
    return undefined;
  }
  const created = tx
    .select({ id: events.requestId })
    .from(events)
    .innerJoin(messages, eq(messages.id, events.messageId))
    .where(
      and(
        eq(events.type, "CREATED"),
        eq(messages.conversationId, message.conversationId),
        sql`${messages.raw} -> 'verified' is distinct from 'true'::jsonb`,
      ),
    );
  const [request] = await tx
    .select()
    .from(requests)
    .where(and(inArray(requests.id, created), isNull(requests.requesterContactId)))
    .orderBy(desc(requests.number))
    .limit(1)
    .for("update");
  return request;
}

// Files a reply of an unverified visitor in the request of its conversation, whatever it says: they
// start another conversation for something else. Nothing tells who they are, so a person looks at the
// request again. Returns undefined when the message needs a request of its own.
async function joinVisitorRequest(
  tx: Transaction,
  turn: Turn,
  message: TurnMessage,
): Promise<string | undefined> {
  const request = await lockVisitorRequest(tx, turn, message);
  if (request === undefined) {
    return undefined;
  }
  const status =
    request.status === "WAITING_FOR_INFO"
      ? await stopWaiting(tx, request.id, message)
      : request.status;
  await joinRequest(tx, message, { ...request, status });
  // A request that was over already waits for a person, for that reason.
  if (!request.needsReview && isOpen(status)) {
    await tx.update(requests).set({ needsReview: true }).where(eq(requests.id, request.id));
    await tx.insert(events).values({
      requestId: request.id,
      type: "REVIEW_REQUESTED",
      actorType: "SYSTEM",
      channel: message.channel,
      messageId: message.id,
      data: { reason: "UNVERIFIED_SENDER" },
    });
  }
  return request.id;
}

// The project a new request is filed under: the one asked for, when the sender may use it, or the
// one identified by the rules.
async function resolveNewRequestProject(
  tx: Transaction,
  turn: ClassifiedTurn,
  projectKey: string | undefined,
): Promise<Result<string | null, "PROJECT_NOT_ALLOWED">> {
  if (projectKey === undefined) {
    return succeed(turn.project.status === "identified" ? turn.project.projectId : null);
  }
  const found = await findProjectId(tx, projectKey);
  if (found === undefined || !assignableProjectIds(turn).includes(found)) {
    return fail("PROJECT_NOT_ALLOWED");
  }
  return succeed(found);
}

// Files the message as a new request from its classification, with the history of the decision.
async function insertRequest(
  tx: Transaction,
  turn: ClassifiedTurn,
  message: TurnMessage,
  projectId: string | null,
  status: RequestStatus,
  extra: {
    reasons?: ReviewReason[];
    duplicateOf?: string | undefined;
    trust?: Trust;
    limit?: MessageLimit;
  } = {},
): Promise<string> {
  const { classification } = turn;
  const { reasons: extraReasons = [], duplicateOf, trust, limit } = extra;
  const reasons = [...reviewReasons(turn, projectId), ...extraReasons];
  const [request] = await tx
    .insert(requests)
    .values({
      projectId,
      requesterContactId: turn.actor.kind === "contact" ? turn.actor.contactId : null,
      type: classification.type,
      status,
      priority: classification.priority,
      title: classification.title,
      summary: classification.summary || null,
      // The message itself describes the request best: rewriting it would cost time and could
      // change its meaning, so the description keeps the sender's words.
      description: cutText(turn.messageText, descriptionLength),
      sourceChannel: message.channel,
      confidence: classification.confidence,
      needsReview: reasons.length > 0 || status === "WAITING_FOR_INFO",
      duplicateOfRequestId: duplicateOf ?? null,
    })
    .returning({ id: requests.id });
  if (request === undefined) {
    throw new Error("The request was not inserted");
  }
  await tx.update(messages).set({ requestId: request.id }).where(eq(messages.id, message.id));

  const origin = {
    requestId: request.id,
    actorType: "AGENT" as const,
    channel: message.channel,
    messageId: message.id,
  };
  await tx.insert(events).values([
    { ...origin, type: "CREATED", data: { title: classification.title, status } },
    {
      ...origin,
      type: "CLASSIFIED",
      data: {
        type: classification.type,
        priority: classification.priority,
        confidence: classification.confidence,
        threshold: turn.reviewThreshold,
        reviewReasons: reasons,
        model: classification.model,
        promptVersion: classification.promptVersion,
        ...(trust === undefined ? {} : { trust }),
        ...(limit === undefined ? {} : { limit }),
      },
    },
  ]);
  return request.id;
}

export function createRequest(
  db: Database,
  turn: ClassifiedTurn,
  input: CreateRequestInput,
): Promise<Result<CreatedRequest, "PROJECT_NOT_ALLOWED" | "PROJECT_AMBIGUOUS" | "NOT_A_REQUEST">> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    if (message.requestId !== null) {
      return succeed({
        request: await loadView(tx, message.requestId),
        created: false,
        duplicate: false,
      });
    }
    const joined = await joinVisitorRequest(tx, turn, message);
    if (joined !== undefined) {
      return succeed({ request: await loadView(tx, joined), created: false, duplicate: true });
    }
    if (isNotARequest(turn)) {
      return fail("NOT_A_REQUEST");
    }
    const candidate =
      turn.duplicate === null
        ? undefined
        : await lockVisibleRequest(tx, turn, turn.duplicate.reference);
    // The candidate was open when the model compared it. If a person closed it since, the message
    // is about a problem that came back: it gets a request of its own. A follow-up stays with the
    // request it names, even closed: a person then looks at it again. When the model is not sure, it
    // gets its own request, linked to the one it named, for a person to decide.
    const continues = isFollowUpType(turn.classification.type);
    const duplicateOf =
      candidate !== undefined &&
      (isOpen(candidate.status) || continues) &&
      isRequester(turn, candidate)
        ? candidate
        : undefined;
    // Someone who writes again about the same problem gets their message in their own request.
    if (
      turn.duplicate !== null &&
      duplicateOf !== undefined &&
      turn.duplicate.confidence >= turn.reviewThreshold
    ) {
      await addToRequest(tx, turn, message, duplicateOf, {
        reason: continues ? "FOLLOW_UP" : "DUPLICATE",
        confidence: turn.duplicate.confidence,
      });
      return succeed({
        request: await loadView(tx, duplicateOf.id),
        created: false,
        duplicate: true,
      });
    }
    // A verified sender can say which project they mean: the agent must ask instead of guessing.
    if (turn.actor.kind === "contact" && turn.project.status === "ambiguous") {
      return fail("PROJECT_AMBIGUOUS");
    }
    const project = await resolveNewRequestProject(tx, turn, input.projectKey);
    if (!project.ok) {
      return project;
    }
    const requestId = await insertRequest(tx, turn, message, project.value, "NEW", {
      // A person may have confirmed meanwhile that the candidate repeats another request.
      duplicateOf: duplicateOf?.duplicateConfirmed
        ? (duplicateOf.duplicateOfRequestId ?? undefined)
        : duplicateOf?.id,
    });
    return succeed({ request: await loadView(tx, requestId), created: true, duplicate: false });
  });
}

// Adds a reply that the agent answered without filing it to the request of its conversation, when it
// comes from an unverified visitor of the widget. Undefined for every other message.
export function fileVisitorReply(db: Database, turn: Turn): Promise<RequestView | undefined> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    const joined =
      message.requestId === null ? await joinVisitorRequest(tx, turn, message) : undefined;
    return joined === undefined ? undefined : loadView(tx, joined);
  });
}

// Files a message the agent left unhandled, for a person to look at, so that no message is lost.
// Returns undefined when the message is already filed or clearly not a request.
export function fileUnhandledMessage(
  db: Database,
  turn: ClassifiedTurn,
  reason: "UNHANDLED" | "UNREADABLE" | "UNPLUGGED" = "UNHANDLED",
): Promise<RequestView | undefined> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    if (message.requestId !== null || isNotARequest(turn)) {
      return undefined;
    }
    const joined = await joinVisitorRequest(tx, turn, message);
    if (joined !== undefined) {
      await giveToPerson(tx, joined, message, reason);
      return loadView(tx, joined);
    }
    const project = turn.project.status === "identified" ? turn.project.projectId : null;
    const requestId = await insertRequest(tx, turn, message, project, "NEW", { reasons: [reason] });
    return loadView(tx, requestId);
  });
}

// Someone who writes too much has their messages beyond the limit gathered for this long.
const gatheringMs = 24 * 60 * 60 * 1000;

const wasSentWith = (trust: Trust) => sql`exists (
  select from ${events}
  where ${events.requestId} = ${requests.id} and ${events.type} = 'CLASSIFIED'
    and ${events.data} @> ${JSON.stringify({ trust })}::jsonb
)`;

// The open request of the same sender that a message beyond the limit joins: the one of its
// conversation, or the one that gathers their messages of the day beyond the limit. An email may be
// written under the name of someone else: it only joins those that were not verified either.
async function requestToJoin(tx: Transaction, turn: Turn, message: TurnMessage, trust: Trust) {
  const isProved = turn.actor.kind === "contact" || message.channel !== "EMAIL";
  const [request] = await tx
    .select({
      id: requests.id,
      status: requests.status,
      needsReview: requests.needsReview,
      isBeyondLimit,
    })
    .from(requests)
    .innerJoin(messages, eq(messages.requestId, requests.id))
    .where(
      and(
        eq(messages.channel, message.channel),
        eq(messages.sender, message.sender),
        turn.actor.kind === "contact"
          ? eq(requests.requesterContactId, turn.actor.contactId)
          : isNull(requests.requesterContactId),
        inArray(requests.status, [...openStatuses]),
        or(
          isProved ? eq(messages.conversationId, message.conversationId) : undefined,
          and(
            gt(requests.createdAt, new Date(Date.now() - gatheringMs)),
            isBeyondLimit,
            wasSentWith(trust),
          ),
        ),
      ),
    )
    .orderBy(desc(eq(messages.conversationId, message.conversationId)), desc(messages.receivedAt))
    .limit(1)
    .for("update", { of: requests });
  return request;
}

// Files a message beyond the limit of its sender for a person, without the model. Those of one sender
// are gathered in one request, so a flood does not hide the requests of everyone else.
export function fileMessageBeyondLimit(
  db: Database,
  turn: ClassifiedTurn,
  trust: Trust,
  limit: MessageLimit,
): Promise<void> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    if (message.requestId !== null) {
      return;
    }
    const joined = await requestToJoin(tx, turn, message, trust);
    if (joined === undefined) {
      const project = turn.project.status === "identified" ? turn.project.projectId : null;
      await insertRequest(tx, turn, message, project, "NEW", {
        reasons: ["TOO_MANY_MESSAGES"],
        trust,
        limit,
      });
      return;
    }
    const origin = {
      requestId: joined.id,
      actorType: "SYSTEM" as const,
      channel: message.channel,
      messageId: message.id,
      data: { reason: "TOO_MANY_MESSAGES", limit },
    };
    await tx.update(messages).set({ requestId: joined.id }).where(eq(messages.id, message.id));
    await tx.insert(events).values({ ...origin, type: "MESSAGE_ADDED" });
    // The sender answered, as when the agent adds the message.
    if (joined.status === "WAITING_FOR_INFO") {
      await stopWaiting(tx, joined.id, message);
    }
    // Nothing else changes on a request that gathers a flood and waits for a person already: they
    // could never close one that changes at each message.
    if (joined.isBeyondLimit && joined.needsReview) {
      return;
    }
    // A request that waits for another reason tells this one too: nobody read the message.
    const reasons = joined.needsReview ? await reviewReasonsOf(tx, joined.id) : [];
    await tx
      .update(requests)
      .set({ needsReview: true, updatedAt: new Date() })
      .where(eq(requests.id, joined.id));
    if (!reasons.includes("TOO_MANY_MESSAGES")) {
      await tx.insert(events).values({ ...origin, type: "REVIEW_REQUESTED" });
    }
  });
}

// Gives to a person a message whose handling failed for good, and returns its request, which its
// sender is told about. The failure can come after the message was filed, such as when the model
// stops before it writes its answer: that request then waits for a person too.
export function fileFailedMessage(db: Database, turn: ClassifiedTurn): Promise<RequestView> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    const filed = message.requestId ?? (await joinVisitorRequest(tx, turn, message));
    if (filed === undefined) {
      const project = turn.project.status === "identified" ? turn.project.projectId : null;
      const requestId = await insertRequest(tx, turn, message, project, "NEW", {
        reasons: ["UNHANDLED"],
      });
      return loadView(tx, requestId);
    }
    await giveToPerson(tx, filed, message, "UNHANDLED");
    return loadView(tx, filed);
  });
}

// A person looks at the request of a message whose sender got no answer.
async function giveToPerson(
  tx: Transaction,
  requestId: string,
  message: TurnMessage,
  reason: "UNHANDLED" | "UNREADABLE" | "UNPLUGGED",
): Promise<void> {
  const [request] = await tx
    .update(requests)
    .set({ needsReview: true })
    .where(eq(requests.id, requestId))
    .returning({ status: requests.status });
  // A question asked then never reached the sender: nobody will answer it.
  const [asked] = await tx
    .select({ value: count() })
    .from(events)
    .where(and(eq(events.messageId, message.id), eq(events.type, "CLARIFICATION_REQUESTED")));
  if (request?.status === "WAITING_FOR_INFO" && (asked?.value ?? 0) > 0) {
    await stopWaiting(tx, requestId, message);
  }
  await tx.insert(events).values({
    requestId,
    type: "REVIEW_REQUESTED",
    actorType: "SYSTEM",
    channel: message.channel,
    messageId: message.id,
    data: { reason },
  });
}

// Gives up the answer that a channel did not send, and will not. The request of the message goes to a
// person; without one, the message is no longer handled, so it can be filed for them.
export function giveUpReply(db: Database, messageId: string): Promise<void> {
  return db.transaction(async (tx) => {
    const message = await lockMessage(tx, messageId);
    if (message === undefined || message.pendingReply === null) {
      return;
    }
    const { requestId } = message;
    await tx
      .update(messages)
      .set({ pendingReply: null, ...(requestId === null && { handledAt: null }) })
      .where(eq(messages.id, messageId));
    if (requestId !== null) {
      await giveToPerson(tx, requestId, message, "UNPLUGGED");
    }
  });
}

// The status changes by a fixed rule of the system, never by a choice of the model.
function setStatus(
  tx: Transaction,
  request: { id: string; status: RequestStatus },
  to: RequestStatus,
  message: TurnMessage,
): Promise<void> {
  return changeOwnStatus(tx, request, to, {
    actorType: "SYSTEM",
    channel: message.channel,
    messageId: message.id,
  });
}

// The sender of a request that waited for them answered: it waits for the team again, or follows
// its original again when it is a confirmed duplicate. Returns its new status.
async function stopWaiting(
  tx: Transaction,
  requestId: string,
  message: TurnMessage,
): Promise<RequestStatus> {
  const original = alias(requests, "original");
  const [followed] = await tx
    .select({ status: original.status })
    .from(requests)
    .innerJoin(original, eq(original.id, requests.duplicateOfRequestId))
    .where(and(eq(requests.id, requestId), requests.duplicateConfirmed));
  const to = followed === undefined ? "NEW" : followedStatus(followed.status, "NEW");
  await setStatus(tx, { id: requestId, status: "WAITING_FOR_INFO" }, to, message);
  return to;
}

// Files the message in an existing request, whatever tool the agent chose for it. When it comes from the
// person who made the request, it answers what the request waited for.
async function addToRequest(
  tx: Transaction,
  turn: Turn,
  message: TurnMessage,
  request: RequestRow,
  data: Record<string, unknown> = {},
): Promise<void> {
  if (!isRequester(turn, request)) {
    await joinRequest(tx, message, request, data);
    return;
  }
  const status =
    request.status === "WAITING_FOR_INFO"
      ? await stopWaiting(tx, request.id, message)
      : request.status;
  // When they name the project of a request filed without one, such as in the answer to a question, the
  // request gets it, by the same rules that identify a new request's.
  const named = turn.project.status === "identified" ? turn.project.projectId : undefined;
  if (
    request.projectId === null &&
    named !== undefined &&
    assignableProjectIds(turn).includes(named)
  ) {
    await tx.update(requests).set({ projectId: named }).where(eq(requests.id, request.id));
    const { projectKey } = await loadView(tx, request.id);
    await tx.insert(events).values({
      requestId: request.id,
      type: "UPDATED",
      actorType: "SYSTEM",
      channel: message.channel,
      messageId: message.id,
      data: { changes: { projectKey: { from: null, to: projectKey } } },
    });
  }
  await joinRequest(tx, message, { ...request, status }, data);
}

// Records that the agent asks the sender for details: on the request of the message, or on a new
// request filed for it. The request waits for the answer, and for a person if no answer comes. One
// that is over stays so: a person decides whether it starts again, not a question of the model.
export function requestClarification(
  db: Database,
  turn: ClassifiedTurn,
): Promise<Result<RequestView, "CLARIFICATION_LIMIT">> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    let requestId = message.requestId;
    if (requestId === null) {
      const project = turn.project.status === "identified" ? turn.project.projectId : null;
      requestId = await insertRequest(tx, turn, message, project, "WAITING_FOR_INFO");
    } else {
      // Locked before counting, so two messages answered at the same time cannot both pass the limit.
      const [request] = await tx
        .select({ status: requests.status })
        .from(requests)
        .where(eq(requests.id, requestId))
        .for("update");
      const [asked] = await tx
        .select({ value: count() })
        .from(events)
        .where(and(eq(events.requestId, requestId), eq(events.type, "CLARIFICATION_REQUESTED")));
      if ((asked?.value ?? 0) >= maxClarifications) {
        await tx.update(requests).set({ needsReview: true }).where(eq(requests.id, requestId));
        await tx.insert(events).values({
          requestId,
          type: "REVIEW_REQUESTED",
          actorType: "SYSTEM",
          channel: message.channel,
          messageId: message.id,
          data: { reason: "CLARIFICATION_LIMIT" },
        });
        return fail("CLARIFICATION_LIMIT");
      }
      if (request !== undefined && isOpen(request.status)) {
        await setStatus(tx, { id: requestId, status: request.status }, "WAITING_FOR_INFO", message);
      }
      await tx.update(requests).set({ needsReview: true }).where(eq(requests.id, requestId));
    }
    await tx.insert(events).values({
      requestId,
      type: "CLARIFICATION_REQUESTED",
      actorType: "AGENT",
      channel: message.channel,
      messageId: message.id,
      // Not the question: code may still replace it. The conversation keeps the one that was sent.
    });
    return succeed(await loadView(tx, requestId));
  });
}

// Types of a message about a request already made, rather than about a new problem.
const followUpTypes = new Set<ClassifiedTurn["classification"]["type"]>([
  "FOLLOW_UP",
  "STATUS_REQUEST",
  "OTHER",
]);

// The request a message without one belongs to, for the question it passes to the team: the
// request it names, the request of its conversation or the one the classifier found when it follows up
// on it, or else a new request filed for it. Undefined when it names a request the sender cannot reach.
async function requestForQuestion(
  tx: Transaction,
  turn: ClassifiedTurn,
  message: TurnMessage,
  reference: string | undefined,
): Promise<string | undefined> {
  const joined = await joinVisitorRequest(tx, turn, message);
  if (joined !== undefined) {
    return joined;
  }
  let existing: RequestRow | undefined;
  if (reference !== undefined) {
    existing = await lockVisibleRequest(tx, turn, reference);
    if (existing === undefined) {
      return undefined;
    }
  } else if (followUpTypes.has(turn.classification.type)) {
    const id = await findConversationRequestId(tx, turn);
    [existing] =
      id === undefined
        ? []
        : await tx.select().from(requests).where(eq(requests.id, id)).for("update");
    const followed = followedReference(turn);
    if (existing === undefined && followed !== undefined) {
      existing = await lockVisibleRequest(tx, turn, followed);
    }
  }
  if (existing === undefined) {
    const project = turn.project.status === "identified" ? turn.project.projectId : null;
    return insertRequest(tx, turn, message, project, "NEW", { reasons: ["QUESTION_FOR_TEAM"] });
  }
  await addToRequest(tx, turn, message, existing);
  return existing.id;
}

// Passes a question or a wish of the sender that the agent cannot answer to the team: on the
// request of the message, the request it is about, the request of its conversation, or a new
// request filed for it. The request waits for a person, who sees the question in its history.
export function forwardToTeam(
  db: Database,
  turn: ClassifiedTurn,
  input: ForwardToTeamInput,
): Promise<Result<RequestView, "NOT_FOUND">> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    const requestId =
      message.requestId ?? (await requestForQuestion(tx, turn, message, input.reference));
    if (requestId === undefined) {
      return fail("NOT_FOUND");
    }
    // A message passes its question to the team once, even when the agent asks twice.
    const [forwarded] = await tx
      .select({ value: count() })
      .from(events)
      .where(
        and(
          eq(events.messageId, message.id),
          eq(events.type, "REVIEW_REQUESTED"),
          sql`${events.data} ? 'question'`,
        ),
      );
    if ((forwarded?.value ?? 0) > 0) {
      return succeed(await loadView(tx, requestId));
    }
    await tx.update(requests).set({ needsReview: true }).where(eq(requests.id, requestId));
    await tx.insert(events).values({
      requestId,
      type: "REVIEW_REQUESTED",
      actorType: "AGENT",
      channel: message.channel,
      messageId: message.id,
      data: { reason: "QUESTION_FOR_TEAM", question: input.question },
    });
    return succeed(await loadView(tx, requestId));
  });
}

type EditableField = "type" | "priority" | "title" | "summary" | "description";
const editableFields: EditableField[] = ["type", "priority", "title", "summary", "description"];

export function updateRequest(
  db: Database,
  turn: Turn,
  input: UpdateRequestInput,
): Promise<
  Result<RequestView, "NOT_FOUND" | "NOT_REQUESTER" | "PROJECT_NOT_ALLOWED" | "NO_CHANGES">
> {
  return db.transaction(async (tx) => {
    // Every command locks the message before the request, so two commands of one turn cannot each
    // hold the lock the other waits for.
    const message = await lockTurnMessage(tx, turn);
    const request = await lockVisibleRequest(tx, turn, input.reference);
    if (request === undefined) {
      return fail("NOT_FOUND");
    }
    // A sender changes only the requests they made: a colleague of the same project, or text that
    // another person wrote and the model read, cannot rewrite theirs.
    if (!isRequester(turn, request)) {
      return fail("NOT_REQUESTER");
    }

    const values: Partial<RequestRow> = {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const field of editableFields) {
      const next = input.changes[field];
      if (next !== undefined && next !== request[field]) {
        Object.assign(values, { [field]: next });
        changes[field] = { from: request[field], to: next };
      }
    }
    if (input.changes.projectKey !== undefined) {
      const projectId = await findProjectId(tx, input.changes.projectKey);
      // Moving a request requires working on the target project, not only seeing the request.
      if (projectId === undefined || !worksOnProject(turn.actor, projectId)) {
        return fail("PROJECT_NOT_ALLOWED");
      }
      if (projectId !== request.projectId) {
        values.projectId = projectId;
        changes.projectKey = {
          from: (await loadView(tx, request.id)).projectKey,
          to: input.changes.projectKey.toUpperCase(),
        };
      }
    }
    if (Object.keys(changes).length === 0) {
      return fail("NO_CHANGES");
    }

    // A person of the team checks what the agent changed.
    await tx
      .update(requests)
      .set({ ...values, needsReview: true })
      .where(eq(requests.id, request.id));
    await tx.insert(events).values({
      requestId: request.id,
      type: "UPDATED",
      actorType: "AGENT",
      channel: message.channel,
      messageId: message.id,
      data: { changes },
    });
    return succeed(await loadView(tx, request.id));
  });
}

export function addMessageToRequest(
  db: Database,
  turn: Turn,
  input: RequestReferenceInput,
): Promise<Result<RequestView, "NOT_FOUND" | "MESSAGE_ALREADY_LINKED">> {
  return db.transaction(async (tx) => {
    const message = await lockTurnMessage(tx, turn);
    const request = await lockVisibleRequest(tx, turn, input.reference);
    if (request === undefined) {
      return fail("NOT_FOUND");
    }
    if (message.requestId === request.id) {
      return succeed(await loadView(tx, request.id));
    }
    if (message.requestId !== null) {
      return fail("MESSAGE_ALREADY_LINKED");
    }

    await addToRequest(tx, turn, message, request);
    return succeed(await loadView(tx, request.id));
  });
}
