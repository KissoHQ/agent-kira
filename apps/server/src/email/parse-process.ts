import { createHash } from "node:crypto";

import EmailReplyParser from "email-reply-parser";
import PostalMime, { addressParser } from "postal-mime";
import { z } from "zod";

import { usualAddress } from "./address.ts";
import { messageIds, type ParsedEmail, type ReadingStep } from "./parse.ts";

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

// The address of a sender or a recipient. Contact forms and some mail clients write an address as the
// name too, without quotes, such as `client@x.example <form@y.example>`: postal-mime then gives no
// address. The one between the brackets is the right one (RFC 5322, 3.4) when the text holds nothing
// else that could be read as an address, a comment or a second person.
const nameThenAddress = /^[^<>,;:()"\\]*<([^\s<>,;:()"\\@]+@[^\s<>,;:()"\\@]+)>\s*$/;
function addressIn(mailbox: { address?: string }, text: string | undefined): string {
  return usualAddress(mailbox.address || nameThenAddress.exec(text ?? "")?.[1] || "");
}

async function readEmail(source: Uint8Array): Promise<ParsedEmail> {
  const email = await PostalMime.parse(source, {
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
