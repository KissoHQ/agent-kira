import type { HeaderBlock } from "./header-block.ts";

// Many mail servers do not sign the type of an email, its encoding and its disposition, which say how
// its text is read. Someone who holds a signed email could then replace them, so that only a text of
// theirs, quoted in the email by the person who signed it, is read. What the text itself shows must
// agree with them.

// How far the beginning of the text is looked for.
const beginningBytes = 4096;
// Written by some mail clients, such as Thunderbird, before the parts of an email.
const usualPreamble =
  /^This is an? (?:(?:cryptographically signed |multi-?part )?message in MIME format\.?|OpenPGP\/MIME signed message \(RFC [\w ]+\))$/i;

const plainEncodings = new Set(["", "7bit", "8bit", "binary"]);
const notBase64 = /[^A-Za-z0-9+/=\s]/;
// A line end written as a code: a real one is never encoded in a text. It would take a text out of
// the quoted line it is in.
const encodedLineEnd = /=0[ad]/i;
// A long line cut by the quoted-printable encoding: read without it, the end of a quoted line would
// become a line of its own, which nothing marks as quoted.
const cutLine = /=[ \t]*\r?\n/;
const notQuotedPrintable = /=(?![\da-f]{2}|[ \t]*\r?\n|$)/i;
const base64Line = /^[A-Za-z0-9+/]{60,}={0,2}$/;

const htmlStart = /^(?:\u00EF\u00BB\u00BF)?\s*</;
const htmlPage = /^(?:\u00EF\u00BB\u00BF)?\s*<(?:!doctype|html|head|body|meta|div|p|table|span)\b/i;
const usualParts = /^multipart\/(?:mixed|alternative|related|signed)$/;

// Alphabets that keep the ASCII characters as they are written. With the others, such as UTF-16, the
// same bytes give another text.
const usualCharset =
  /^(?:utf-?8|(?:us-)?ascii|iso-8859-\d+|windows-(?:125\d|874)|koi8-[ru]|gb(?:k|2312|18030)|big5|euc-(?:jp|kr)|shift_jis)$/i;

const mediaType = /^[a-z]+\/[a-z0-9.+-]+(?=;|$| )/i;
const parameters = /^(?: ?; ?[a-z0-9*-]+=(?:"[^"\\]*"|[^ ;"()]+))* ?;? ?$/i;
const parameter = /; ?([a-z0-9*-]+)=(?:"([^"\\]*)"|([^ ;"()]+))/gi;

// The parameters of a type by their name in small letters, or undefined when they can be read in
// several ways: written twice, or in pieces such as `boundary*0`.
function parametersOf(text: string): Map<string, string> | undefined {
  if (!parameters.test(text)) {
    return undefined;
  }
  const found = [...text.matchAll(parameter)].map(
    ([, name = "", quoted, plain]) => [name.toLowerCase(), quoted ?? plain ?? ""] as const,
  );
  const byName = new Map(found);
  return byName.size === found.length && found.every(([name]) => !name.includes("*"))
    ? byName
    : undefined;
}

function firstLine(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  return lines.find((line) => line !== "" && !usualPreamble.test(line)) ?? "";
}

function encodingAgrees(encoding: string, isMultipart: boolean, body: Buffer): boolean {
  const isPlain = plainEncodings.has(encoding);
  // Each part then says its own encoding.
  if (isMultipart) {
    return isPlain;
  }
  const text = body.toString("latin1");
  if (isPlain) {
    const isQuotedPrintable = cutLine.test(text) && !notQuotedPrintable.test(text);
    return !isQuotedPrintable && !base64Line.test(firstLine(text));
  }
  return encoding === "base64"
    ? !notBase64.test(text)
    : encoding === "quoted-printable" && !encodedLineEnd.test(text);
}

// The types of the first two parts of an email.
function firstPartTypes(boundary: string, body: Buffer): (string | undefined)[] {
  const types: (string | undefined)[] = [];
  let start = body.indexOf(`--${boundary}`);
  while (start !== -1 && types.length < 2) {
    const head = body.toString("latin1", start, start + beginningBytes).split(/\r?\n\r?\n/)[0];
    types.push(/\ncontent-type:\s*([^\s;]+)/i.exec(head ?? "")?.[1]?.toLowerCase());
    start = body.indexOf(`\n--${boundary}`, start + 1);
  }
  return types;
}

function typeAgrees(type: string, encoding: string, body: Buffer): boolean {
  const name = mediaType.exec(type)?.[0].toLowerCase();
  const given = parametersOf(type.slice(name?.length));
  if (given === undefined || !usualCharset.test(given.get("charset") ?? "utf-8")) {
    return false;
  }
  const beginning = body.toString("latin1", 0, beginningBytes);
  const first = firstLine(beginning);
  const shown = encoding === "base64" ? Buffer.from(beginning, "base64").toString("latin1") : first;
  if (name === "text/plain") {
    // The parts of an email, or a page, would be read as one text, with what they quote.
    return !/^--\S/.test(first) && !htmlPage.test(shown);
  }
  if (name === "text/html") {
    return htmlStart.test(shown);
  }
  const boundary = usualParts.test(name ?? "") ? given.get("boundary") : undefined;
  if (boundary === undefined || first !== `--${boundary}`) {
    return false;
  }
  // The same text in two forms: read one after the other, the second one would show what it quotes
  // without the marks of the first one.
  const isTwoForms = firstPartTypes(boundary, body).join(" ") === "text/plain text/html";
  return name === "multipart/alternative" || !isTwoForms;
}

// Whether the way an email is read is signed, or agrees with what its text shows.
export function isReadAsSigned(
  source: Buffer,
  { fields, bodyStart }: HeaderBlock,
  signed: Set<string>,
): boolean {
  const type = fields.get("content-type") ?? "text/plain";
  const encoding = (fields.get("content-transfer-encoding") ?? "").toLowerCase();
  const disposition = (fields.get("content-disposition") ?? "inline").toLowerCase();
  const body = source.subarray(bodyStart);
  return (
    // The text of an attachment is not read: the email would look empty.
    (signed.has("content-disposition") || disposition === "inline") &&
    (signed.has("content-type") || typeAgrees(type, encoding, body)) &&
    (signed.has("content-transfer-encoding") ||
      encodingAgrees(encoding, /^multipart\//i.test(type), body))
  );
}
