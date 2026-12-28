import type {
  actorType,
  eventType,
  requestPriority,
  requestStatus,
  requestType,
} from "../db/schema.ts";
import { wrapUntrusted } from "../untrusted.ts";

// What the tools return, as the model reads it: the codes of the database are replaced by plain
// words, so the model can answer "where is it?" without guessing what NEW means, and does not
// copy codes into its answer. The outcomes recorded for the code keep the codes.

type Words<T extends { enumValues: [string, ...string[]] }> = Record<
  T["enumValues"][number],
  string
>;

const statusWords: Words<typeof requestStatus> = {
  NEW: "new: no one of the team has started on it yet",
  IN_PROGRESS: "in progress: the team is working on it",
  WAITING_FOR_INFO: "waiting for information from the sender",
  RESOLVED: "resolved by the team",
  CLOSED: "closed",
};

const priorityWords: Words<typeof requestPriority> = {
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  CRITICAL: "critical",
};

const typeWords: Words<typeof requestType> = {
  BUG: "bug",
  FEATURE_REQUEST: "request for a new feature",
  CHANGE_REQUEST: "request to change something delivered",
  EVOLUTION: "improvement of an existing feature",
  SUPPORT: "support question",
  FOLLOW_UP: "follow-up of an earlier request",
  STATUS_REQUEST: "question about the status of a request",
  OTHER: "other message",
};

const eventWords: Words<typeof eventType> = {
  CREATED: "request filed",
  CLASSIFIED: "classified automatically",
  UPDATED: "details changed",
  STATUS_CHANGED: "status changed",
  MESSAGE_ADDED: "a message was added",
  CLARIFICATION_REQUESTED: "a question was asked to the sender",
  REVIEW_REQUESTED: "the team was asked to look at the request",
  REVIEWED: "checked by a person of the team",
  // The history given to the model leaves these out (see teamEvents).
  MARKED_DUPLICATE: "checked by a person of the team",
  DUPLICATE_REJECTED: "checked by a person of the team",
  MESSAGE_MOVED: "checked by a person of the team",
};

const actorWords: Words<typeof actorType> = {
  AGENT: "the agent",
  HUMAN: "a person of the team",
  SYSTEM: "an automatic rule",
};

function lookup(words: Record<string, string>, value: unknown): string | undefined {
  return typeof value === "string" && Object.hasOwn(words, value) ? words[value] : undefined;
}

// Fields that hold text written by senders, or by the model from what a sender wrote. Another
// person may have written it, so it is marked as data, like the message being handled.
const senderTextFields = new Set(["title", "summary", "description", "question", "text"]);
const senderTextTag = "sender_text";

function explainField(key: string, value: unknown): unknown {
  if (senderTextFields.has(key) && typeof value === "string") {
    return wrapUntrusted(value, senderTextTag);
  }
  switch (key) {
    case "status": {
      return lookup(statusWords, value) ?? value;
    }
    case "priority": {
      return value === null ? "not set" : (lookup(priorityWords, value) ?? value);
    }
    case "type": {
      return lookup(typeWords, value) ?? lookup(eventWords, value) ?? value;
    }
    case "by": {
      return lookup(actorWords, value) ?? value;
    }
    default: {
      return explainForModel(value);
    }
  }
}

export function explainForModel(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => explainForModel(item));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, explainField(key, item)]),
    );
  }
  return value;
}
