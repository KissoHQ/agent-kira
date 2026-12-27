import { createHash } from "node:crypto";

import { unreadableSender } from "@request-agent/core";
import { decodeWords } from "postal-mime";

import type { ParsedEmail } from "./parse.ts";

// The beginning of an email is enough to find who it says it comes from.
const searchedBytes = 64 * 1024;
const maxFieldLength = 300;
// Its address can come after a long name, and the erasure of a person looks for it.
const maxSenderLength = 1000;

// The value of a header field, read without any library, as text to show and never as a proof. All of
// its values when it comes several times, which is one reason why an email cannot be read.
function fieldIn(lines: string[], name: string, maxLength = maxFieldLength): string {
  const values: string[] = [];
  let isInside = false;
  for (const line of lines) {
    // A long value goes on over the next lines, which then start with a space.
    if (/^[ \t]/.test(line)) {
      values.push(...(isInside ? [`${values.pop() ?? ""}${line}`] : []));
    } else {
      isInside = line.toLowerCase().startsWith(`${name}:`);
      values.push(...(isInside ? [line.slice(name.length + 1).trim()] : []));
    }
  }
  if (values.length === 0) {
    return "(absent)";
  }
  // Neither line breaks nor invisible characters: the field cannot look like another one.
  return decodeWords(values.join(", ").slice(0, maxLength))
    .replaceAll(/[\p{C}\p{Z}]+/gu, " ")
    .trim();
}

// What is stored for an email that cannot be read: a text for the team, which tells how to find it in
// the mailbox. Nothing of it is taken for sure: its sender is not known, and gets no answer.
export function standInFor(source: Uint8Array): ParsedEmail {
  const start = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
    .subarray(0, searchedBytes)
    .toString("utf8");
  const headers = start.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const lines = headers.split(/\r?\n/);
  const id = `<${createHash("sha256").update(source).digest("hex")}@unreadable>`;
  return {
    messageId: id,
    inReplyTo: null,
    references: [],
    from: unreadableSender,
    recipients: [],
    subject: `E-mail illisible : ${fieldIn(lines, "subject")}`,
    sentAt: undefined,
    text: [
      "KIRA n'a pas pu lire cet e-mail : il est mal formé, ou trop lourd à lire. Ouvrez-le dans la boîte de l'agent.",
      "",
      `Expéditeur indiqué, non vérifié : ${fieldIn(lines, "from", maxSenderLength)}`,
      `Date indiquée : ${fieldIn(lines, "date")}`,
    ].join("\n"),
    headers: [],
    attachments: [],
  };
}
