import { describe, expect, it } from "vitest";

import { formatConfidence } from "./labels.ts";

describe("formatConfidence", () => {
  it("never looks surer than it is, next to the threshold that sent the message to review", () => {
    expect([0.9989, 0.99996, 0.99, 0.57, 1, 0].map(formatConfidence)).toEqual([
      "99,8 %",
      "99,9 %",
      "99 %",
      "57 %",
      "100 %",
      "0 %",
    ]);
    expect(formatConfidence(null)).toBe("—");
  });
});
