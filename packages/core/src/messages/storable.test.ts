import { describe, expect, it } from "vitest";

import { storable } from "./storable.ts";

describe("storable", () => {
  it("replaces what PostgreSQL refuses, in the texts and the names of a payload", () => {
    expect(storable({ "a\0": ["b\0", "😀".slice(0, 1)], c: { d: 1, e: null, f: true } })).toEqual({
      "a\u{FFFD}": ["b\u{FFFD}", "\u{FFFD}"],
      c: { d: 1, e: null, f: true },
    });
  });

  it("keeps the rest as it is", () => {
    const date = new Date();
    expect(storable({ text: "Déjà 😀", date })).toEqual({ text: "Déjà 😀", date });
  });
});
