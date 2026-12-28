import { expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { listChannelStates, saveChannelStates } from "./states.ts";

useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const since = new Date("2026-12-28T10:00:00Z");
const report = {
  channel: "SLACK",
  state: "ON",
  source: "SITE",
  label: "Exemple",
  problem: null,
  settingsAt: since,
  since,
} as const;

it("gives the web interface the last state the server told", async () => {
  const now = new Date("2026-12-28T10:05:00Z");
  await saveChannelStates(getServerDatabase(), [report], since);
  const problem = { ...report, state: "PROBLEM", problem: "KEY_REFUSED", since: now } as const;
  await saveChannelStates(getServerDatabase(), [problem], now);

  expect(await listChannelStates(getAppDatabase(), now)).toEqual([
    { ...problem, seenAt: now, isSilent: false },
  ]);
});

it("notices a server that no longer tells anything", async () => {
  await saveChannelStates(getServerDatabase(), [report], since);
  const isSilent = async (afterMs: number) =>
    (await listChannelStates(getAppDatabase(), new Date(since.getTime() + afterMs)))[0]?.isSilent;

  expect(await isSilent(60_000)).toBe(false);
  expect(await isSilent(121_000)).toBe(true);
});
