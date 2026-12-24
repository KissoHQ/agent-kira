import { describe, expect, it } from "vitest";

import { causeIn } from "./process.ts";

describe("causeIn", () => {
  it.each([
    [
      "[1:0x1]  1034 ms: Mark-Compact\n\nFATAL ERROR: Reached heap limit Allocation failed\n----- Native stack trace -----",
      ", FATAL ERROR: Reached heap limit Allocation failed",
    ],
    [
      "node:internal/errors:540\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod'\n    at x",
      ", Error [ERR_MODULE_NOT_FOUND]",
    ],
    ["file.ts:1\nTypeError: secret of the email\n    at x", ", TypeError"],
    ["", ""],
  ])("keeps the kind of the failure, and nothing the email could hold: %j", (written, cause) => {
    expect(causeIn(written)).toBe(cause);
  });
});
