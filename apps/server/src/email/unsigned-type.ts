import { isAscii, isUtf8 } from "node:buffer";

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
// An accent written as a code: a real text has no such pair of codes.
const codedAccent = /=[89A-F][\dA-F]=[89AB][\dA-F]/;
const notQuotedPrintable = /=(?![\da-f]{2}|[ \t]*\r?\n|$)/i;
const base64Line = /^[A-Za-z0-9+/]{60,}={0,2}$/;

// The beginning of a page: a tag or a comment, and not an address such as <https://acme.example>.
const htmlStart = /^(?:\u00EF\u00BB\u00BF)?\s*<(?:!|[a-z][a-z\d]*(?:[\s/>]|$))/i;
const usualParts = /^multipart\/(?:mixed|alternative|related|signed)$/;

// Alphabets that keep the ASCII characters as they are written. With the others, such as UTF-16, the
// same bytes give another text.
const usualCharset =
  /^(?:utf-?8|(?:us-)?ascii|iso-8859-\d+|windows-(?:125\d|874)|koi8-[ru]|gb(?:k|2312|18030)|big5|euc-(?:jp|kr)|shift_jis)$/i;

const utf8 = /^utf-?8$/i;
// The older alphabets of Western Europe, which give the same accents.
const westernCharset = /^(?:iso-8859-15?|windows-1252)$/i;

// A separator, then the first field of a part.
const partStart = /^--\S.*\r?\ncontent-/im;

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
    const isQuotedPrintable =
      codedAccent.test(text) || (cutLine.test(text) && !notQuotedPrintable.test(text));
    return !isQuotedPrintable && !base64Line.test(firstLine(text));
  }
  return encoding === "base64"
    ? !notBase64.test(text)
    : encoding === "quoted-printable" && !encodedLineEnd.test(text);
}

// More parts than any real email has.
const maxParts = 1000;

// The headers of the parts of an email, each one after its separator, up to one more than the limit.
function partHeaders(boundary: string, body: Buffer): string[] {
  const separator = `--${boundary}`;
  const heads: string[] = [];
  let start = body.indexOf(separator);
  while (start !== -1 && heads.length <= maxParts) {
    const [head = ""] = body
      .toString("latin1", start + separator.length, start + beginningBytes)
      .split(/\r?\n\r?\n/);
    // Followed by something else, it is the separator of other parts, or the end of these ones.
    if (/^[ \t]*\r?\n/.test(head)) {
      heads.push(head);
    }
    start = body.indexOf(`\n${separator}`, start);
    start = start === -1 ? -1 : start + 1;
  }
  return heads;
}

const typeOfPart = (head: string) =>
  /\ncontent-type:\s*([^\s;]+)/i.exec(head)?.[1]?.toLowerCase() ?? "text/plain";

// Whether a part after the first one holds a page to read, which can be the other form of the same
// text. A page sent as a file is not read.
function hasPageAfterText([first = "", ...next]: string[]): boolean {
  return (
    typeOfPart(first) !== "text/html" &&
    next.some(
      (head) =>
        /^(?:text\/html$|multipart\/)/.test(typeOfPart(head)) &&
        !/\ncontent-disposition:\s*attachment/i.test(head),
    )
  );
}

// The bytes of a text before their alphabet is known.
function decoded(encoding: string, body: Buffer): Buffer {
  if (encoding === "base64") {
    return Buffer.from(body.toString("latin1"), "base64");
  }
  return encoding === "quoted-printable"
    ? Buffer.from(
        body
          .toString("latin1")
          .replaceAll(/=([\da-f]{2})/gi, (_, code: string) =>
            String.fromCodePoint(Number.parseInt(code, 16)),
          ),
        "latin1",
      )
    : body;
}

// With another alphabet, the accents would change, and the line that starts the history, such as
// "Eve a écrit :", would not be recognized.
function charsetAgrees(charset: string, text: Buffer): boolean {
  if (isAscii(text)) {
    return usualCharset.test(charset);
  }
  return isUtf8(text) ? utf8.test(charset) : westernCharset.test(charset);
}

function typeAgrees(type: string, encoding: string, body: Buffer): boolean {
  const name = mediaType.exec(type)?.[0].toLowerCase();
  const given = parametersOf(type.slice(name?.length));
  if (given === undefined) {
    return false;
  }
  const beginning = body.toString("latin1", 0, beginningBytes);
  const first = firstLine(beginning);
  const shown = encoding === "base64" ? Buffer.from(beginning, "base64").toString("latin1") : first;
  if (name === "text/plain" || name === "text/html") {
    // The parts of an email, or a page, would be read as one text, with what they quote.
    const isPage = htmlStart.test(shown);
    return (
      isPage === (name === "text/html") &&
      !partStart.test(beginning) &&
      charsetAgrees(given.get("charset") ?? "utf-8", decoded(encoding, body))
    );
  }
  const boundary = usualParts.test(name ?? "") ? given.get("boundary") : undefined;
  if (boundary === undefined || first !== `--${boundary}`) {
    return false;
  }
  const heads = partHeaders(boundary, body);
  // A line such as "-----Original Message-----" looks like a separator, but no part follows it.
  if (heads.length > maxParts || !/^[ \t]*\r?\ncontent-/i.test(heads[0] ?? "")) {
    return false;
  }
  // The same text in two forms: read one after the other, the second one would show what it quotes
  // without the marks of the first one.
  return name === "multipart/alternative" || !hasPageAfterText(heads);
}

// Whether the way an email is read is signed, or agrees with what its text shows.
export function isReadAsSigned(
  source: Uint8Array,
  { fields, bodyStart }: HeaderBlock,
  signed: Set<string>,
): boolean {
  const type = fields.get("content-type") ?? "text/plain";
  const encoding = (fields.get("content-transfer-encoding") ?? "").toLowerCase();
  const disposition = (fields.get("content-disposition") ?? "inline").toLowerCase();
  const body = Buffer.from(source.buffer, source.byteOffset + bodyStart, source.length - bodyStart);
  return (
    // The text of an attachment is not read: the email would look empty.
    (signed.has("content-disposition") || disposition === "inline") &&
    (signed.has("content-type") || typeAgrees(type, encoding, body)) &&
    (signed.has("content-transfer-encoding") ||
      encodingAgrees(encoding, /^multipart\//i.test(type), body))
  );
}
