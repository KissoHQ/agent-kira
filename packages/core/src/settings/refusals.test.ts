import { expect, it } from "vitest";

import { isRefusedMailbox, isRefusedSlackKey } from "./refusals.ts";

const failure = (fields: object) => Object.assign(new Error("Command failed"), fields);

it("tells a refused Slack key from an outage of Slack", () => {
  expect(isRefusedSlackKey("invalid_auth")).toBe(true);
  expect(isRefusedSlackKey("token_revoked")).toBe(true);
  expect(isRefusedSlackKey("ratelimited")).toBe(false);
  expect(isRefusedSlackKey("fatal_error")).toBe(false);
  expect(isRefusedSlackKey(undefined)).toBe(false);
});

it("tells a refused password from a mail server that is busy or down", () => {
  expect(isRefusedMailbox(failure({ authenticationFailed: true }))).toBe(true);
  expect(
    isRefusedMailbox(
      failure({ authenticationFailed: true, serverResponseCode: "AUTHENTICATIONFAILED" }),
    ),
  ).toBe(true);
  expect(
    isRefusedMailbox(failure({ authenticationFailed: true, serverResponseCode: "UNAVAILABLE" })),
  ).toBe(false);
  expect(isRefusedMailbox(failure({ code: "ECONNREFUSED" }))).toBe(false);
  expect(isRefusedMailbox("down")).toBe(false);
});
