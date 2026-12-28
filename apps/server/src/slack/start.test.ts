import { getSlackCursor } from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { afterEach, expect, it, vi } from "vitest";

import { answered, botUserId, nothingWritten, teamId } from "../../test/fake-slack.ts";
import { connectSlack } from "./connect.ts";
import { startSlackIfConfigured } from "./start.ts";

vi.mock("./connect.ts");

useTestDatabase();
const getServerDatabase = useServerTestDatabase();

afterEach(() => {
  vi.unstubAllEnvs();
});

it("reads what was written since the last time as soon as the connection opens", async () => {
  vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
  vi.stubEnv("SLACK_APP_TOKEN", "xapp-test");
  vi.mocked(connectSlack).mockImplementation((_tokens, { onConnection }) =>
    Promise.resolve({
      events: { on: () => {} },
      web: {
        postInThread: () => Promise.reject(new Error("Nothing to post")),
        findInThread: () => Promise.resolve(undefined),
        addReaction: () => Promise.resolve(),
      },
      history: nothingWritten,
      botUserId,
      teamId,
      start: () => {
        onConnection(true);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    }),
  );
  const states: boolean[] = [];

  const isStarted = await startSlackIfConfigured({
    handler: () => ({
      db: getServerDatabase(),
      handle: answered(null),
      stop: () => Promise.resolve(),
      close: () => Promise.resolve(),
    }),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    onStop: () => {},
    onConnection: (isConnected) => states.push(isConnected),
  });

  expect(isStarted).toBe(true);
  expect(states).toEqual([true]);
  // The first reading keeps the time of the connection.
  await expect.poll(() => getSlackCursor(getServerDatabase(), teamId)).toEqual(expect.any(Date));
});
