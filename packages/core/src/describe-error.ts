import { DrizzleQueryError } from "drizzle-orm";
import { z } from "zod";

import { cutText } from "./messages/inbox.ts";

// Longest description of an error: some quote the whole text they fail on.
const maxLength = 500;
// Beginning of an error searched for what to hide: the search in a whole email would take minutes.
const maxSearchedLength = 4 * maxLength;

// Frames of the stack kept for a failure of the code itself.
const maxFrames = 10;

const field = z.string().min(1).optional().catch(undefined);

// PostgreSQL names what refused the data in these fields, and copies the data itself in others,
// such as `detail`, which are left out.
const failureFields = z.object({
  code: field,
  severity: field,
  table: field,
  column: field,
  constraint: field,
});

// The "data exception" codes of PostgreSQL: their message quotes the value that was refused.
const dataException = /^22/;

const address = /[^\s<>"'(),:;]+@[^\s<>"'(),:;]+/g;

// The errors of the AI SDK quote the whole answer they could not read, before why.
const quotedAnswer = /\b(Text|Value): .*?(?=\.?\s*Error message:|$)/gs;

function messageOf(error: unknown): string {
  if (error instanceof DrizzleQueryError) {
    // Its message holds every value of the query, such as a whole email.
    return `The database query failed: ${error.cause === undefined ? "no cause given" : messageOf(error.cause)}`;
  }
  if (error instanceof SyntaxError) {
    // Its message quotes the text that is not valid JSON.
    return "A text is not in the expected format";
  }
  if (!(error instanceof Error)) {
    return String(error);
  }
  const { code, severity, ...names } = failureFields.parse(error);
  // A connection refused on every address of the server has no message, only a code.
  const message =
    severity !== undefined && code !== undefined && dataException.test(code)
      ? "a value was refused"
      : error.message || code || error.name;
  const details = [
    severity === undefined ? undefined : code,
    ...Object.entries(names).map(([name, value]) => value && `${name} ${value}`),
  ].filter((detail) => detail !== undefined);
  return details.length === 0 ? message : `${message} (${details.join(", ")})`;
}

// What an error says, for the logs, without the texts of the people it may quote: the values of a
// database query, an answer of the model, email addresses. Its length is bounded.
export function describeError(error: unknown): string {
  const description = messageOf(error)
    .slice(0, maxSearchedLength)
    .replaceAll(quotedAnswer, "$1: not shown")
    .replaceAll(address, "<address>");
  return cutText(description, maxLength);
}

// The same with where the code failed, for an unexpected failure.
export function describeFailure(error: unknown): string {
  const { stack = "", message = "" } = error instanceof Error ? error : {};
  // The stack starts with the message, whose lines can look like the ones that follow.
  const start = stack.indexOf(message);
  const frames = (start === -1 ? "" : stack.slice(start + message.length))
    .split("\n")
    .filter((line) => /^\s+at /.test(line));
  return [describeError(error), ...frames.slice(0, maxFrames)].join("\n");
}
