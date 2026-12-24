import type { HeaderBlock } from "./header-block.ts";

// Many mail servers sign neither the type of an email nor its encoding, which say how its text is
// read. Someone who holds a signed email could then replace them, so that only a text of theirs,
// quoted in the email by the person who signed it, is read. What the text itself shows must agree
// with them.

// How far the beginning of the text is looked for.
const beginningBytes = 4096;
// Written by some mail clients, such as Thunderbird, before the parts of an email.
const usualPreamble =
  /^This is a (?:cryptographically signed |multi-?part )?message in MIME format\.?$/i;

const plainEncodings = new Set(["", "7bit", "8bit", "binary"]);
const notBase64 = /[^A-Za-z0-9+/=\s]/;
// A line end written as a code: a real one is never encoded in a text. It would take a text out of
// the quoted line it is in.
const encodedLineEnd = /=0[ad]/i;

const mediaType = /^[a-z]+\/[a-z0-9.+-]+(?=;|$| )/i;
const parameters = /^(?: ?; ?[a-z0-9*-]+=(?:"[^"\\]*"|[^ ;"()]+))* ?;? ?$/i;
const parameter = /; ?([a-z0-9*-]+)=(?:"([^"\\]*)"|([^ ;"()]+))/gi;

// The text that separates the parts of an email, when there is one way only to read it.
function boundaryOf(typeParameters: string): string | undefined {
  if (!parameters.test(typeParameters)) {
    return undefined;
  }
  const boundaries = [...typeParameters.matchAll(parameter)].filter(([, name]) =>
    name?.toLowerCase().startsWith("boundary"),
  );
  const [only] = boundaries;
  return boundaries.length === 1 && only?.[1]?.toLowerCase() === "boundary"
    ? (only[2] ?? only[3])
    : undefined;
}

function firstLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  return lines.find((line) => line !== "" && !usualPreamble.test(line)) ?? "";
}

function encodingAgrees(encoding: string, isMultipart: boolean, body: Buffer): boolean {
  if (plainEncodings.has(encoding)) {
    return true;
  }
  if (isMultipart) {
    return false;
  }
  const text = body.toString("latin1");
  return encoding === "base64"
    ? !notBase64.test(text)
    : encoding === "quoted-printable" && !encodedLineEnd.test(text);
}

function typeAgrees(type: string, encoding: string, body: Buffer): boolean {
  const name = mediaType.exec(type)?.[0].toLowerCase();
  const beginning = body.toString("latin1", 0, beginningBytes);
  const first = firstLine(beginning);
  if (name === "text/plain") {
    // The parts of an email would be read as one text, with what they quote.
    return !/^--\S/.test(first);
  }
  if (name === "text/html") {
    const html =
      encoding === "base64" ? Buffer.from(beginning, "base64").toString("latin1") : first;
    // With or without the mark that some programs write at the start of a UTF-8 text.
    return /^(?:\u00EF\u00BB\u00BF)?\s*</.test(html);
  }
  const boundary = name?.startsWith("multipart/") ? boundaryOf(type.slice(name.length)) : undefined;
  return boundary !== undefined && first === `--${boundary}`;
}

// Whether the way an email is read is signed, or agrees with what its text shows.
export function isReadAsSigned(
  source: Buffer,
  { fields, bodyStart }: HeaderBlock,
  signed: Set<string>,
): boolean {
  const type = fields.get("content-type") ?? "text/plain";
  const encoding = (fields.get("content-transfer-encoding") ?? "").toLowerCase();
  const body = source.subarray(bodyStart);
  return (
    (signed.has("content-type") || typeAgrees(type, encoding, body)) &&
    (signed.has("content-transfer-encoding") ||
      encodingAgrees(encoding, /^multipart\//i.test(type), body))
  );
}
