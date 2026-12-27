import type { ClassifiedTurn, ToolOutcome } from "@request-agent/core";

// The texts whose links, addresses and phone numbers an answer may give: only what the sender or the
// team wrote.

// The names an answer may repeat, wherever they are in a value given to the model. Not the titles of
// requests: their words come from a message that anyone may have written.
const nameFields = new Set(["name", "organization", "project"]);

export function namesIn(value: unknown): string[] {
  if (typeof value !== "object" || value === null) {
    return [];
  }
  return Object.entries(value).flatMap(([field, item]) => {
    if (typeof item === "string") {
      return nameFields.has(field) ? [item] : [];
    }
    return namesIn(item);
  });
}

// The subject of an email comes first in its text. In a reply, it is the one of someone else.
const repliedSubject = /^\s*(?:re|r\u00E9p?|aw|sv|antw|odp|ref)\s*(?:\[\d+\])?\s*:/iu;
// Everything in an email passed on may come from someone else: the marks of their text depend on the
// mail program.
const forwardedSubject = /^\s*(?:tr|fwd?|wg|rv|enc|doorst|i|v[bs]|pd)\s*:/iu;

// What the sender wrote themselves in the message.
function writtenBySender(messageText: string): string[] {
  const lines = messageText.split("\n");
  const [subject = ""] = lines;
  if (forwardedSubject.test(subject)) {
    return [];
  }
  const own = repliedSubject.test(subject) ? lines.slice(1) : lines;
  // On Slack, ">>>" quotes everything that follows it.
  const quoted = own.findIndex((line) => line.startsWith(">>>"));
  return own.slice(0, quoted === -1 ? undefined : quoted).filter((line) => !line.startsWith(">"));
}

// The help articles, the names it repeats, and what the sender wrote. Not what the message quotes from
// someone else, nor the title or the description of a request: a link to a trap would then come from
// KIRA. An unverified sender may have forged the address the answer goes to: their own links are not
// sent there.
export function linkSources(
  { actor, messageText }: ClassifiedTurn,
  outcomes: ToolOutcome[],
  names: string[],
): string[] {
  const articles = outcomes.flatMap((outcome) =>
    outcome.tool === "search_knowledge_base"
      ? outcome.result.flatMap(({ title, body }) => [title, body])
      : [],
  );
  if (actor.kind === "anonymous") {
    return articles;
  }
  return [
    ...articles,
    ...writtenBySender(messageText),
    ...names,
    ...outcomes.flatMap((outcome) => namesIn(outcome.result)),
  ];
}
