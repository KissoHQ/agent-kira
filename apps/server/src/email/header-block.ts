// The fields the agent reads: each one may come once (RFC 5322, 3.6). With two of them, the check of
// the signature would cover the last one while the agent reads the first one.
const readOnce = new Set([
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
]);

const fieldStart = /^([!-9;-~]+)[ \t]*:/;
const continuation = /^[ \t]/;
const lineFeed = 0x0a;

// The lines of the headers, without their line ends, up to the empty line. A line end is written CRLF,
// or LF alone as some mail servers store it: any other carriage return stays in the line.
function* headerLines(source: Buffer): Generator<string> {
  let start = 0;
  while (start < source.length) {
    const end = source.indexOf(lineFeed, start);
    const line = source.toString("latin1", start, end === -1 ? source.length : end);
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text === "") {
      return;
    }
    yield text;
    start = end === -1 ? source.length : end + 1;
  }
}

// Why the headers of an email could be read in two ways, or undefined when they cannot. Where the
// headers end, and which field counts, differ from one library to another when an email breaks the
// rules: someone could add a text to a signed email that only the agent reads.
export function headerProblem(source: Uint8Array): string | undefined {
  const seen = new Set<string>();
  for (const line of headerLines(
    Buffer.from(source.buffer, source.byteOffset, source.byteLength),
  )) {
    const name = fieldStart.exec(line)?.[1]?.toLowerCase();
    const isRead = name !== undefined || (seen.size > 0 && continuation.test(line));
    if (!isRead || line.includes("\r")) {
      return "a line of its headers is not a field";
    }
    if (name !== undefined && seen.has(name) && readOnce.has(name)) {
      return `it has two ${name} fields`;
    }
    seen.add(name ?? "");
  }
  return undefined;
}
