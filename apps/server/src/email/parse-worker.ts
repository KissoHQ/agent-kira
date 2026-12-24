import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";

import EmailReplyParser from "email-reply-parser";
import PostalMime from "postal-mime";
import { z } from "zod";

import type { ParsedEmail, ReadingStep } from "./parse.ts";

// Runs in a thread of its own, started by parseEmail for one email: reading an email written to be
// slow keeps this thread busy, never the server, and the thread is stopped when it takes too long.

// The beginning of an email is enough to read the request, and the stored text is cut shorter still
// (see the business core). Cutting first keeps the conversions below fast whatever the email holds.
const maxReadLength = 100_000;

// Parts inside parts: a real email has a few levels, even with forwarded emails inside. Each level
// is compared with every line, so many levels would make a large email slow to read.
const maxPartLevels = 50;
// Forwarded emails inside each other: each level keeps its own copy of what it holds.
const maxForwardedLevels = 3;

// A plain text version of an HTML-only email, good enough for the classifier to read.
function htmlToText(html: string): string {
  return (
    html
      .slice(0, maxReadLength)
      .replaceAll(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
      .replaceAll(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
      // A tag ends at the next bracket, so a run of "<" without ">" is not scanned again and again.
      .replaceAll(/<[^<>]+>/g, "")
      .replaceAll("&nbsp;", " ")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&amp;", "&")
      .replaceAll(/\n{3,}/g, "\n\n")
      .trim()
  );
}

// Without the earlier messages quoted in a reply, the classifier reads what the sender just wrote.
function newPart(text: string): string {
  const visible = new EmailReplyParser().read(text).getVisibleText().trim();
  return visible === "" ? text.trim() : visible;
}

function messageIds(value: string | undefined): string[] {
  return value?.match(/<[^<>\s]+>/g) ?? [];
}

async function readEmail(source: Uint8Array): Promise<ParsedEmail> {
  const email = await PostalMime.parse(source, {
    maxNestingDepth: maxPartLevels,
    maxRfc822NestingDepth: maxForwardedLevels,
  });
  const from = email.from?.address?.toLowerCase();
  if (from === undefined || from === "") {
    throw new Error("The email has no sender address");
  }
  const fullText = (email.text ?? (email.html === undefined ? "" : htmlToText(email.html))).slice(
    0,
    maxReadLength,
  );
  const recipients = [...(email.to ?? []), ...(email.cc ?? [])]
    .map((recipient) => recipient.address?.toLowerCase() ?? "")
    .filter((address) => address !== "");
  return {
    // A message without Message-ID still needs a stable identity, so a repeated delivery is
    // recognized: its content gives one.
    messageId:
      email.messageId ?? `<${createHash("sha256").update(source).digest("hex")}@no-message-id>`,
    inReplyTo: messageIds(email.inReplyTo)[0] ?? null,
    references: messageIds(email.references),
    from,
    recipients,
    subject: email.subject ?? null,
    sentAt: email.date === undefined ? new Date() : new Date(email.date),
    text: fullText.trim(),
    headers: email.headers.map(({ key, value }) => ({ key, value })),
    attachments: email.attachments.map((attachment) => ({
      filename: attachment.filename ?? "unnamed",
      contentType: attachment.mimeType,
      sizeBytes:
        typeof attachment.content === "string"
          ? Buffer.byteLength(attachment.content)
          : attachment.content.byteLength,
    })),
  };
}

const post = (step: ReadingStep) => {
  // The rule is about windows of a browser: the port of a thread takes no origin.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  parentPort?.postMessage(step);
};

const email = await readEmail(z.instanceof(Uint8Array).parse(workerData));
// Handed over before the slowest step, so an email whose quoted history cannot be found in time is
// still read, with its whole text.
post({ email });
post({ newText: newPart(email.text) });
