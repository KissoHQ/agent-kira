// PostgreSQL stores neither the null character nor half of a two-part character, such as an emoji cut
// in the middle, in its texts and its JSON. A message that holds one must not be refused for that:
// the character is replaced by the usual mark of an unknown one.
const unknownCharacter = "\u{FFFD}";

export function storableText(text: string): string {
  return text.toWellFormed().replaceAll("\0", unknownCharacter);
}

// The same for every text inside a payload.
export function storable(value: unknown): unknown {
  if (typeof value === "string") {
    return storableText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => storable(item));
  }
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [storableText(key), storable(item)]),
    );
  }
  return value;
}
