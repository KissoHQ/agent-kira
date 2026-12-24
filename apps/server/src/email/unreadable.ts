import { createHash } from "node:crypto";

import { decodeWords } from "postal-mime";

import type { ParsedEmail } from "./parse.ts";

// The beginning of an email is enough to find who it says it comes from.
const searchedBytes = 64 * 1024;
const maxFieldLength = 300;

// The value of a header field, read without any library, as text to show and never as a proof.
function fieldIn(lines: string[], name: string): string {
  const index = lines.findIndex((line) => line.toLowerCase().startsWith(`${name}:`));
  if (index === -1) {
    return "(absent)";
  }
  const value = [lines[index]?.slice(name.length + 1) ?? ""];
  // A long value goes on over the next lines, which then start with a space.
  for (const line of lines.slice(index + 1)) {
    if (!/^[ \t]/.test(line)) {
      break;
    }
    value.push(line);
  }
  const text = value.join(" ").slice(0, maxFieldLength);
  // Neither line breaks nor invisible characters: the field cannot look like another one.
  return decodeWords(text)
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
    from: "expéditeur inconnu",
    recipients: [],
    subject: `E-mail illisible : ${fieldIn(lines, "subject")}`,
    sentAt: undefined,
    text: [
      "KIRA n'a pas pu lire cet e-mail : il est mal formé, ou trop lourd à lire. Ouvrez-le dans la boîte de l'agent.",
      "",
      `Expéditeur indiqué, non vérifié : ${fieldIn(lines, "from")}`,
      `Date indiquée : ${fieldIn(lines, "date")}`,
    ].join("\n"),
    headers: [],
    attachments: [],
  };
}
