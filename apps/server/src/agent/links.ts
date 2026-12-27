import type { ClassifiedTurn, ToolOutcome } from "@request-agent/core";

// The links, addresses and phone numbers of a text. The sender trusts what KIRA sends: an answer only
// gives those that come from a source the sender or the team wrote.

// A link with its scheme, such as "https://example.com/help" or "http://192.0.2.1".
const schemeLink = String.raw`\p{L}[\p{L}\p{N}+.-]*:\/\/[^\s<>|"«»]+`;
// An email address or a domain, with its path if any: mail programs and Slack make a link of
// "example.com" too. The text before a dot is only read from its start, so a long word costs one
// pass.
const nameCharacter = String.raw`[\p{L}\p{N}._%+-]`;
const bareLink = String.raw`(?:${nameCharacter}+@)?${nameCharacter}+\.\p{L}{2,}(?![\p{L}\p{N}])(?::\d+)?(?:[/?#][^\s<>|"«»]*)?`;
const links = new RegExp(`(?<!${nameCharacter})(?:${schemeLink}|${bareLink})`, "giu");

// "+33 1 23 45 67 89" or "01.23.45.67.89".
const phoneNumbers = /(?<![\d+])(?:\+\d(?:[\s.()-]{0,3}\d){7,14}|0[1-9](?:[\s.-]?\d{2}){4})(?!\d)/g;

// The same link is written with or without its scheme, in capitals, or at the end of a sentence.
function normalizeLink(link: string): string {
  return link
    .toLowerCase()
    .replace(/^\p{L}[\p{L}\p{N}+.-]*:\/\//u, "")
    .replace(/^[._%+-]+/, "")
    .replace(/[^\p{L}\p{N}]{1,20}$/u, "");
}

function linksIn(text: string): string[] {
  return Array.from(text.matchAll(links), ([link]) => normalizeLink(link));
}

function phoneNumbersIn(text: string): string[] {
  return Array.from(text.matchAll(phoneNumbers), ([phone]) => phone.replaceAll(/[^\d+]/g, ""));
}

// Those of the text that none of the sources gives. The site of a link of a source is known too.
export function unknownLinks(text: string, sources: string[]): string[] {
  const knownLinks = new Set(
    sources
      .flatMap(linksIn)
      .flatMap((link) => [link, normalizeLink(link.replace(/[/?#].*$/su, ""))]),
  );
  const knownPhones = new Set(sources.flatMap(phoneNumbersIn));
  return [
    ...linksIn(text).filter((link) => !knownLinks.has(link)),
    ...phoneNumbersIn(text).filter((phone) => !knownPhones.has(phone)),
  ];
}

// The names and titles an answer may repeat, wherever they are in a value given to the model.
const nameFields = new Set(["name", "organization", "project", "title"]);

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

// The texts whose links an answer may give: the help articles, the names and titles it repeats, and
// what the sender wrote. Not what the message quotes from someone else, nor the description of a
// request: a link to a trap would then come from KIRA. An unverified sender may have forged the
// address the answer goes to: their own links are not sent there.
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
  const written = messageText.split("\n").filter((line) => !line.startsWith(">"));
  return [
    ...articles,
    ...written,
    ...names,
    ...outcomes.flatMap((outcome) => namesIn(outcome.result)),
  ];
}
