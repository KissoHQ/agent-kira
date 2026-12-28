import { and, type AnyColumn, desc, eq, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Classification, Classifier, EarlierRequest } from "../classification/classifier.ts";
import type { Database } from "../db/client.ts";
import { messages, requests } from "../db/schema.ts";
import { cutText } from "../messages/inbox.ts";
import { visibleRequests } from "./access.ts";
import { formatReference } from "./reference.ts";
import type { Turn } from "./turn.ts";

// Earlier messages given to the classifier, so a reply such as "still the same problem" can be
// recognized as a follow-up. Bounded, since every message is text written by someone else.
const contextMessageCount = 4;
const contextMessageLength = 600;
const unclassifiedTitleLength = 80;
// The latest requests of the sender given to the classifier, whatever their status: people also come
// back to a problem that was closed.
const earlierRequestCount = 10;

// A turn whose message has been classified. Only code computes it: the language model receives the
// result and cannot change the type, the confidence or the review it leads to.
// A request of the same sender that the message may be about, with the confidence of the model in it: the
// open one that a new request repeats, or the one that a follow-up continues, even closed. The model that
// writes the answer reads it, so it is never the request of someone else.
export interface PossibleDuplicate {
  reference: string;
  confidence: number;
}

export interface ClassifiedTurn extends Turn {
  // Subject and body of the message, as the sender wrote them.
  messageText: string;
  classification: Classification;
  reviewThreshold: number;
  // Set only when the model named an existing request: null otherwise.
  duplicate: PossibleDuplicate | null;
}

// Types of a message about a request already made, which belongs with that request.
const followUpTypes = new Set<Classification["type"]>(["FOLLOW_UP", "STATUS_REQUEST"]);

export const isFollowUpType = (type: Classification["type"]): boolean => followUpTypes.has(type);

// The request that a follow-up continues, when the model is sure of it.
export const followedReference = ({
  classification,
  duplicate,
  reviewThreshold,
}: ClassifiedTurn): string | undefined =>
  isFollowUpType(classification.type) &&
  duplicate !== null &&
  duplicate.confidence >= reviewThreshold
    ? duplicate.reference
    : undefined;

// The messages of a conversation that its sender knows for sure: what they wrote, and what was answered
// to them. Someone who joins the email thread of a colleague did not get the rest of it. On Slack, a
// thread is read by everyone, and this does not apply.
function knownToSender(
  db: Database,
  turn: Turn,
  current: { sender: string; conversationId: string },
): SQL | undefined {
  const { actor } = turn;
  // The address of an unknown sender can be forged: it gives nothing a contact wrote.
  const isTheirs = (table: { sender: AnyColumn; authorContactId: AnyColumn }) =>
    actor.kind === "contact"
      ? eq(table.authorContactId, actor.contactId)
      : and(eq(table.sender, current.sender), isNull(table.authorContactId));
  const asked = alias(messages, "asked");
  const theirMessages = db
    .select({ externalId: asked.externalId })
    .from(asked)
    .where(and(eq(asked.conversationId, current.conversationId), isTheirs(asked)));
  return or(
    and(eq(messages.direction, "INBOUND"), isTheirs(messages)),
    and(eq(messages.direction, "OUTBOUND"), inArray(messages.inReplyTo, theirMessages)),
  );
}

// Earlier messages of the conversation, oldest first, and the request it is linked to, when the
// sender can reach them.
export async function conversationContext(db: Database, turn: Turn): Promise<string> {
  const [current] = await db
    .select({
      channel: messages.channel,
      sender: messages.sender,
      conversationId: messages.conversationId,
      sentAt: messages.sentAt,
    })
    .from(messages)
    .where(eq(messages.id, turn.messageId));
  if (current === undefined) {
    throw new Error(`Message ${turn.messageId} must be stored before the agent handles it`);
  }
  const earlier = await db
    .select({
      direction: messages.direction,
      bodyText: messages.bodyText,
      requestId: messages.requestId,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, current.conversationId),
        lt(messages.sentAt, current.sentAt),
        current.channel === "SLACK" ? undefined : knownToSender(db, turn, current),
      ),
    )
    .orderBy(desc(messages.sentAt))
    .limit(contextMessageCount);
  const lines = earlier.toReversed().map((message) => {
    const author = message.direction === "INBOUND" ? "Sender" : "Agent";
    return `${author}: ${cutText(message.bodyText, contextMessageLength)}`;
  });

  const linkedRequestId = earlier.find((message) => message.requestId !== null)?.requestId;
  if (linkedRequestId !== undefined && linkedRequestId !== null) {
    const [request] = await db
      .select({ number: requests.number, title: requests.title, status: requests.status })
      .from(requests)
      .where(and(eq(requests.id, linkedRequestId), visibleRequests(turn.actor)));
    if (request !== undefined) {
      lines.push(
        `This conversation is linked to request ${formatReference(request.number)}: ` +
          `${request.title} (status ${request.status}).`,
      );
    }
  }
  return lines.join("\n");
}

// The requests that the sender of the message made themselves, latest first, but for the one this
// message is already filed under, and about its project when it is known: others may read the channel of
// a project. Nobody else's: the title and the summary written from them reach the sender.
async function earlierRequests(db: Database, turn: Turn): Promise<EarlierRequest[]> {
  if (turn.actor.kind !== "contact") {
    return [];
  }
  const rows = await db
    .select({ number: requests.number, title: requests.title, status: requests.status })
    .from(requests)
    .where(
      and(
        eq(requests.requesterContactId, turn.actor.contactId),
        visibleRequests(turn.actor),
        turn.project.status === "identified"
          ? or(eq(requests.projectId, turn.project.projectId), isNull(requests.projectId))
          : undefined,
        sql`not exists (
          select from ${messages} where ${messages.id} = ${turn.messageId}
            and ${messages.requestId} = ${requests.id}
        )`,
      ),
    )
    .orderBy(desc(requests.updatedAt), desc(requests.number))
    .limit(earlierRequestCount);
  return rows.map(({ number, title, status }) => ({
    reference: formatReference(number),
    title,
    status,
  }));
}

export async function classifyTurn(
  db: Database,
  turn: Turn,
  options: { classify: Classifier; reviewThreshold: number },
): Promise<ClassifiedTurn> {
  const [message] = await db
    .select({ subject: messages.subject, bodyText: messages.bodyText })
    .from(messages)
    .where(eq(messages.id, turn.messageId));
  if (message === undefined) {
    throw new Error(`Message ${turn.messageId} must be stored before the agent handles it`);
  }
  const text =
    message.subject === null ? message.bodyText : `${message.subject}\n\n${message.bodyText}`;
  const { about, ...classification } = await options.classify({
    text,
    context: await conversationContext(db, turn),
    requests: await earlierRequests(db, turn),
  });
  return {
    ...turn,
    messageText: text,
    classification,
    reviewThreshold: options.reviewThreshold,
    // For another type, the requests of the sender are compared with the whole message afterwards.
    duplicate: about !== undefined && isFollowUpType(classification.type) ? about : null,
  };
}

// A turn for a message the model could not classify, for example while Ollama is down: filed as
// OTHER with no confidence, so it waits for a person instead of being lost.
export async function unclassifiedTurn(db: Database, turn: Turn): Promise<ClassifiedTurn> {
  const [message] = await db
    .select({ subject: messages.subject, bodyText: messages.bodyText })
    .from(messages)
    .where(eq(messages.id, turn.messageId));
  if (message === undefined) {
    throw new Error(`Message ${turn.messageId} must be stored before the agent handles it`);
  }
  const text =
    message.subject === null ? message.bodyText : `${message.subject}\n\n${message.bodyText}`;
  const title = cutText((message.subject ?? message.bodyText).trim(), unclassifiedTitleLength);
  return withoutClassification(turn, text, title || "(no title)");
}

// The same without any text of the message, for one whose texts could not be filed: the team reads
// them in the message itself, which the request shows.
export function textlessTurn(turn: Turn): ClassifiedTurn {
  return withoutClassification(turn, "", "Message à lire dans sa conversation");
}

function withoutClassification(turn: Turn, messageText: string, title: string): ClassifiedTurn {
  return {
    ...turn,
    messageText,
    reviewThreshold: 1,
    duplicate: null,
    classification: {
      type: "OTHER",
      priority: null,
      title,
      summary: "",
      confidence: 0,
      model: "none",
      promptVersion: "none",
    },
  };
}

export type ReviewReason =
  | "LOW_CONFIDENCE"
  | "PROJECT_AMBIGUOUS"
  | "PROJECT_UNKNOWN"
  | "UNVERIFIED_SENDER"
  // The request may repeat another one: a person confirms or rejects it.
  | "POSSIBLE_DUPLICATE"
  // The sender wrote about a request that was resolved or closed.
  | "REPLY_AFTER_CLOSING"
  // A person took the message out of another request.
  | "MOVED_MESSAGE"
  // The agent ended without filing the message, so the system filed it.
  | "UNHANDLED"
  // The message could not be read, so a person opens it where it arrived.
  | "UNREADABLE"
  // Its channel was unplugged before the agent read it: nobody answered its sender.
  | "UNPLUGGED"
  // Its sender, or strangers together, wrote more than the model is given.
  | "TOO_MANY_MESSAGES"
  // The agent asked the sender for details: a person takes over if no answer comes.
  | "QUESTION_TO_SENDER"
  // The agent asked as many questions as it may, and still misses something.
  | "CLARIFICATION_LIMIT"
  // The agent changed the request, as its sender asked.
  | "CHANGED_BY_AGENT"
  // The agent passed a question or a wish of the sender that it cannot answer to the team.
  | "QUESTION_FOR_TEAM";

// Why a new request must wait for a person, given the project it is filed under. An empty list
// means the agent's decision can be trusted without review.
export function reviewReasons(turn: ClassifiedTurn, projectId: string | null): ReviewReason[] {
  const reasons: ReviewReason[] = [];
  if (turn.classification.confidence < turn.reviewThreshold) {
    reasons.push("LOW_CONFIDENCE");
  }
  if (turn.project.status === "ambiguous") {
    reasons.push("PROJECT_AMBIGUOUS");
  } else if (projectId === null) {
    reasons.push("PROJECT_UNKNOWN");
  }
  if (turn.actor.kind === "anonymous") {
    reasons.push("UNVERIFIED_SENDER");
  }
  if (turn.duplicate !== null && turn.duplicate.confidence < turn.reviewThreshold) {
    reasons.push("POSSIBLE_DUPLICATE");
  }
  return reasons;
}

// A confident OTHER, such as thanks or an advertisement, is not filed as a request. The message
// itself stays stored with its conversation.
export function isNotARequest(turn: ClassifiedTurn): boolean {
  return (
    turn.classification.type === "OTHER" && turn.classification.confidence >= turn.reviewThreshold
  );
}
