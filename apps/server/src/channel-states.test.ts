import type { ChannelReport } from "@request-agent/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createChannelStates } from "./channel-states.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const settingsAt = new Date("2026-12-28T10:00:00Z");
const plan = { state: "CONNECTING", source: "SITE", settingsAt } as const;

function follow(failing = false) {
  const saved: ChannelReport[][] = [];
  const errors: unknown[] = [];
  const states = createChannelStates({
    save: (reports) => {
      if (failing) {
        return Promise.reject(new Error("The database is down"));
      }
      saved.push(reports);
      return Promise.resolve();
    },
    onError: (error) => errors.push(error),
  });
  states.begin("SLACK", plan);
  const last = async () => {
    await vi.advanceTimersByTimeAsync(0);
    return saved.at(-1)?.[0];
  };
  return { states, saved, errors, last };
}

it("tells that a channel connects, then that it is on, and to what", async () => {
  const { states, last } = follow();
  expect(await last()).toMatchObject({ channel: "SLACK", ...plan, label: null, problem: null });

  states.label("SLACK", "Exemple");
  states.connection("SLACK", true);
  expect(await last()).toMatchObject({ state: "ON", label: "Exemple", since: new Date() });
});

it("tells a refused key at once, whatever fails after, until the channel connects", async () => {
  const { states, last } = follow();
  states.problem("SLACK", "KEY_REFUSED");
  expect(await last()).toMatchObject({ state: "PROBLEM", problem: "KEY_REFUSED" });

  states.problem("SLACK", "UNREACHABLE");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(await last()).toMatchObject({ problem: "KEY_REFUSED" });

  states.connection("SLACK", true);
  expect(await last()).toMatchObject({ state: "ON", problem: null });
});

it("tells a lost connection only when it lasts", async () => {
  const { states, last } = follow();
  states.connection("SLACK", true);

  states.connection("SLACK", false);
  await vi.advanceTimersByTimeAsync(60_000);
  states.connection("SLACK", true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await last()).toMatchObject({ state: "ON" });

  states.connection("SLACK", false);
  await vi.advanceTimersByTimeAsync(60_000);
  states.problem("SLACK", "UNREACHABLE");
  await vi.advanceTimersByTimeAsync(31_000);
  expect(await last()).toMatchObject({ state: "PROBLEM", problem: "UNREACHABLE" });
});

it("goes on telling, so a server that stopped is noticed, and survives a database that is down", async () => {
  const { states, saved } = follow();
  await vi.advanceTimersByTimeAsync(95_000);
  expect(saved).toHaveLength(4);

  states.stop();
  await vi.advanceTimersByTimeAsync(95_000);
  expect(saved).toHaveLength(4);

  const down = follow(true);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(down.errors).toHaveLength(2);
});
