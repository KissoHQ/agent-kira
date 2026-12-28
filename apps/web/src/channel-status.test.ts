import type { ToldState } from "@request-agent/core";
import { describe, expect, it } from "vitest";

import { type ChannelStatus, channelStatus, isPassing } from "./channel-status.ts";

const since = new Date("2026-12-28T13:05:00Z");
const told: ToldState = {
  channel: "SLACK",
  state: "ON",
  source: "SITE",
  label: "Exemple",
  problem: null,
  settingsAt: null,
  since,
  seenAt: since,
  isSilent: false,
};
const refused: ToldState = { ...told, state: "PROBLEM", problem: "KEY_REFUSED" };

interface Case {
  when: string;
  state: ToldState | undefined;
  isWaiting?: boolean;
  expected: Partial<ChannelStatus>;
  passes?: boolean;
}
const cases: Case[] = [
  { when: "it is connected", state: told, expected: { kind: "ON", label: "Exemple" } },
  { when: "it is off", state: { ...told, state: "OFF" }, expected: { kind: "OFF" } },
  {
    when: "it connects",
    state: { ...told, state: "CONNECTING" },
    expected: { kind: "CONNECTING" },
    passes: true,
  },
  {
    when: "it has a problem",
    state: refused,
    expected: { kind: "PROBLEM", problem: "KEY_REFUSED", since },
  },
  {
    when: "it has new settings to take up",
    state: refused,
    isWaiting: true,
    expected: { kind: "CHANGING" },
    passes: true,
  },
  // Nothing will take the settings up: "in progress" would last for ever.
  {
    when: "the server stopped",
    state: { ...told, isSilent: true },
    isWaiting: true,
    expected: { kind: "SILENT", since },
  },
  {
    when: "no server ever told anything",
    state: undefined,
    isWaiting: true,
    expected: { kind: "SILENT", since: undefined },
  },
];

describe("what the pages tell about a channel", () => {
  it.each(cases)("when $when", ({ state, isWaiting = false, expected, passes = false }) => {
    const status = channelStatus(state, () => isWaiting);

    expect(status).toMatchObject(expected);
    expect(isPassing(status)).toBe(passes);
  });
});
