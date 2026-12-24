// The fields the agent reads: each one may come once (RFC 5322, 3.6). With two of them, the check of
// the signature would cover the last one while the agent reads the first one.
export const readOnce = [
  "from",
  "to",
  "cc",
  "subject",
  "date",
  "message-id",
  "in-reply-to",
  "references",
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "auto-submitted",
  "precedence",
];

// Without a space before the colon: only old emails have one (RFC 5322, 4.5), and the library that
// reads the email then does not know the field, while the one that checks the signature does.
const field = /^([!-9;-~]+):(.*)$/;
const continuation = /^[ \t]/;
const lineFeed = 0x0a;

export interface HeaderBlock {
  // The value of each field, on one line, by its name in small letters. The first one when several.
  fields: Map<string, string>;
  // Where the text of the email starts in its source.
  bodyStart: number;
}

// The headers of an email, or why they could be read in two ways. Where the headers end, and which
// field counts, differ from one library to another when an email breaks the rules: someone could add
// a text to a signed email that only the agent reads. A line ends with CRLF, or with LF alone as some
// mail servers store it.
export function readHeaders(source: Buffer): HeaderBlock | { problem: string } {
  const lines = new Map<string, string[]>();
  let current: string[] | undefined;
  let start = 0;
  while (start < source.length) {
    const end = source.indexOf(lineFeed, start);
    const written = source.toString("latin1", start, end === -1 ? source.length : end);
    const line = written.endsWith("\r") ? written.slice(0, -1) : written;
    start = end === -1 ? source.length : end + 1;
    if (line === "") {
      break;
    }
    const [, name, value] = field.exec(line) ?? [];
    if (line.includes("\r") || (name === undefined && !(current && continuation.test(line)))) {
      return { problem: "a line of its headers is not a field" };
    }
    if (name === undefined) {
      current?.push(line);
    } else {
      const key = name.toLowerCase();
      if (lines.has(key) && readOnce.includes(key)) {
        return { problem: `it has two ${key} fields` };
      }
      current = [value ?? ""];
      if (!lines.has(key)) {
        lines.set(key, current);
      }
    }
  }
  const fields = new Map(
    [...lines].map(([key, parts]) => [key, parts.join(" ").replaceAll(/\s+/g, " ").trim()]),
  );
  return { fields, bodyStart: start };
}
