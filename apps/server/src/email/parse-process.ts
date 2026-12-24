import { createHash } from "node:crypto";

import EmailReplyParser from "email-reply-parser";
import PostalMime, { addressParser } from "postal-mime";
import { z } from "zod";

import { addressIn } from "./address.ts";
import { readHeaders } from "./header-block.ts";
import { messageIds, type ParsedEmail, type ReadingStep } from "./parse.ts";
import { withoutUnsignedBlanks } from "./unsigned-blanks.ts";

// Runs in a process of its own, started by parseEmail for one email: reading an email written to be
// slow keeps this process busy, never the server, and it is stopped when it takes too long.

// The beginning of an email is enough to read the request, and the stored text is cut shorter still
// (see the business core). Cutting first keeps the conversions below fast whatever the email holds.
const maxReadLength = 100_000;

// Parts inside parts: a real email has a few levels, even with forwarded emails inside. More are only
// found in emails made to be slow to read.
const maxPartLevels = 50;
// Forwarded emails inside each other: each level keeps its own copy of what it holds.
const maxForwardedLevels = 3;

// Enough for a list or a piece of code.
const maxIndent = 40;

// A type that asks to join the lines that end with a space (RFC 3676).
const joinedLines = /((?:^|\n)content-type:(?:[^\n]|\n[ \t])*?;\s*)format(?=\s*=\s*"?flowed)/i;

// The start of the earlier messages, as Outlook writes it: a title, or the sender then the date.
const outlookHistory =
  /^(?:\*?-{2,30} ?(?:original message|message d['\u2019]origine|mensaje original|urspr\u00FCngliche nachricht) ?-{2,30}\*?$|\*?(?:from|de|von)[ \u00A0]?:.*\n(?:.*\n)?\*?(?:sent|date|envoy\u00E9(?: le)?|gesendet|datum|enviado(?: el)?|fecha)[ \u00A0]?:)/im;

const scriptOrComment = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?(?:-->|$)/gi;
const tagWithAttributes = /<(\/?[a-z][a-z\d]*)\b(?:[^<>"']|"[^"]*"|'[^']*')*(>?)/gi;

// Marks each line that an HTML text quotes with ">", as a plain text does. Without it, a text written
// by someone else would read like one of the sender.
function withQuoteMarks(html: string): string {
  let depth = 0;
  return html
    .split(/(<\/?blockquote\b[^<>]*>)/i)
    .map((piece) => {
      if (/^<blockquote\b/i.test(piece)) {
        depth += 1;
        return "\n";
      }
      if (/^<\/blockquote\b/i.test(piece)) {
        depth = Math.max(0, depth - 1);
        return "\n";
      }
      return depth === 0
        ? piece
        : piece.replaceAll(/^|\n|<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/gi, "\n&gt; ");
    })
    .join("");
}

// A plain text version of an HTML-only email, good enough for the classifier to read.
function htmlToText(html: string): string {
  return (
    withQuoteMarks(
      html
        .slice(0, maxReadLength)
        .replaceAll(scriptOrComment, "")
        // Without their attributes, whose value could look like the end of a quote.
        .replaceAll(tagWithAttributes, (tag, name: string, end: string) =>
          end === "" ? tag : `<${name}>`,
        ),
    )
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

// The email as it is read: what a signature does not cover must not change what its text says.
function asSigned(source: Uint8Array): Uint8Array {
  const headers = readHeaders(Buffer.from(source.buffer, source.byteOffset, source.byteLength));
  // Its headers can be read in several ways: its sender is never verified.
  if ("problem" in headers) {
    return source;
  }
  const email = Buffer.from(withoutUnsignedBlanks(source, headers, maxIndent));
  // Joining lines would mix a text that the email quotes with the one of the sender. Another name, of
  // the same length, leaves each line as it is.
  const fields = email.toString("latin1", 0, headers.bodyStart).replace(joinedLines, "$1x-flow");
  email.write(fields, "latin1");
  return email;
}

// Without the earlier messages quoted in a reply, the classifier reads what the sender just wrote.
function newPart(fullText: string): string {
  const text = fullText.replaceAll("\r\n", "\n");
  // Outlook does not mark the lines of the history. A line of it that starts with ">" would end the
  // history for the library, and the rest would read like a text of the sender: cut it before.
  const own = text.slice(0, outlookHistory.exec(text)?.index).trim();
  const visible = new EmailReplyParser()
    .read(own === "" ? text : own)
    .getVisibleText()
    .trim();
  return visible === "" ? text.trim() : visible;
}

// The longest identifier kept as it is: a line of an email holds 998 characters (RFC 5322, 2.1.1).
// Beyond, PostgreSQL could not index it.
const maxIdLength = 998;

const hashOf = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

// The identifier of an email or of its thread, always the same for the same email.
function usualId(id: string): string {
  return id.length <= maxIdLength ? id : `<${hashOf(id)}@long-message-id>`;
}

// The date an email gives. Undefined when there is no such day, or no such year in a real email: the
// time our server got it is used then.
function dateIn(value: string | undefined): Date | undefined {
  const date = new Date(value ?? "");
  const year = date.getUTCFullYear();
  return year >= 1970 && year <= 9999 ? date : undefined;
}

async function readEmail(source: Uint8Array): Promise<ParsedEmail> {
  const email = await PostalMime.parse(asSigned(source), {
    maxNestingDepth: maxPartLevels,
    maxRfc822NestingDepth: maxForwardedLevels,
  });
  // Read from the header itself: the name that postal-mime gives is decoded, and could hide brackets.
  const senders = email.headers.filter(({ key }) => key === "from");
  const [sender] = senders;
  // One header, which names one sender. RFC 5322 (3.6) allows several addresses in it, but each server
  // could then check another one than the one read here.
  const isOneSender =
    senders.length === 1 && addressParser(sender?.value ?? "", { flatten: true }).length === 1;
  const from = isOneSender ? addressIn(email.from ?? {}, sender?.value) : "";
  if (from === "") {
    throw new Error("The email has no sender address");
  }
  const fullText = (email.text ?? (email.html === undefined ? "" : htmlToText(email.html))).slice(
    0,
    maxReadLength,
  );
  const recipients = [...(email.to ?? []), ...(email.cc ?? [])]
    .map((recipient) => addressIn(recipient, recipient.name))
    .filter((address) => address !== "");
  return {
    // A message without Message-ID still needs a stable identity, so a repeated delivery is
    // recognized: its content gives one.
    messageId: usualId(email.messageId ?? `<${hashOf(source)}@no-message-id>`),
    inReplyTo: messageIds(email.inReplyTo).map((id) => usualId(id))[0] ?? null,
    references: messageIds(email.references).map((id) => usualId(id)),
    from,
    recipients,
    // A signature does not cover the number of its blanks either.
    subject: email.subject?.replaceAll(/\s+/g, " ") ?? null,
    sentAt: dateIn(email.date),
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

// Resolves once the server has the step: the work that follows keeps this process too busy to send
// the rest of a large one.
const post = (step: ReadingStep) =>
  new Promise<void>((resolve) => {
    process.send?.(step, () => {
      resolve();
    });
  });

process.once("message", async (data) => {
  const { source } = z.object({ source: z.instanceof(Uint8Array) }).parse(data);
  try {
    const email = await readEmail(source);
    // Handed over before the slowest step, so an email whose quoted history cannot be found in time
    // is still read, with its whole text.
    await post({ email });
    await post({ newText: newPart(email.text) });
  } catch (error) {
    await post({ refusedBecause: error instanceof Error ? error.message : String(error) });
  }
});
