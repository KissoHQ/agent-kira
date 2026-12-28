import type { HeaderBlock } from "./header-block.ts";

const lineFeed = 0x0a;
const carriageReturn = 0x0d;
const space = 0x20;
const tab = 0x09;
const isBlank = (byte: number | undefined) => byte === space || byte === tab;

// The email without the blanks of its text that a signature does not cover (RFC 6376, 3.4.4): those
// that end a line, how many follow each other, and whether they are spaces or tabs. Anyone who holds
// a signed email can change them, to hide what is written after thousands of spaces, or so that the
// start of the quoted history is not recognized. A line keeps up to `maxIndent` blanks at its start.
export function withoutUnsignedBlanks(
  source: Uint8Array,
  { bodyStart }: HeaderBlock,
  maxIndent: number,
): Uint8Array {
  const kept = new Uint8Array(source);
  let length = bodyStart;
  let lineStart = bodyStart;
  let isIndent = true;
  for (let index = bodyStart; index < source.length; index += 1) {
    const byte = source[index] ?? 0;
    if (byte === lineFeed || (byte === carriageReturn && source[index + 1] === lineFeed)) {
      while (length > lineStart && isBlank(kept[length - 1])) {
        length -= 1;
      }
    }
    if (!isBlank(byte)) {
      kept[length] = byte;
      length += 1;
      isIndent = byte === lineFeed;
      lineStart = isIndent ? length : lineStart;
    } else if (isIndent ? length - lineStart < maxIndent : !isBlank(kept[length - 1])) {
      kept[length] = isIndent ? byte : space;
      length += 1;
    }
  }
  return kept.subarray(0, length);
}
