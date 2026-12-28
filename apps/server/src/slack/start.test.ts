import { type ChannelProblem, getSlackCursor } from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { expect, it, vi } from "vitest";

import { answered, botUserId, nothingWritten, teamId } from "../../test/fake-slack.ts";
import type { ChannelContext } from "../channel.ts";
import { connectSlack } from "./connect.ts";
import { startSlack } from "./start.ts";

vi.mock("./connect.ts");

useTestDatabase();
const getServerDatabase = useServerTestDatabase();

const tokens = { botToken: "xoxb-test", appToken: "xapp-test" };
const context = (): ChannelContext => ({
  handler: () => ({
    db: getServerDatabase(),
    handle: answered(null),
    stop: () => {},
    close: () => Promise.resolve(),
  }),
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  onStop: () => {},
  onConnection: () => {},
  onProblem: () => {},
  onLabel: () => {},
});

it("reads what was written since the last time as soon as the connection opens", async () => {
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
      teamName: "Exemple",
      start: () => {
        onConnection(true);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    }),
  );
  const states: boolean[] = [];

  const labels: string[] = [];

  await startSlack(
    { ...context(), onConnection: (state) => states.push(state), onLabel: (l) => labels.push(l) },
    tokens,
  );

  expect(labels).toEqual(["Exemple"]);
  expect(states).toEqual([true]);
  // The first reading keeps the time of the connection.
  await expect.poll(() => getSlackCursor(getServerDatabase(), teamId)).toEqual(expect.any(Date));
});

const refusal = (error: string) =>
  Object.assign(new Error(error), { code: "slack_webapi_platform_error", data: { error } });

it("tells which key Slack refuses, and that an outage is not one", () => {
  // Never connected: only the reasons matter here.
  vi.mocked(connectSlack).mockImplementation((_tokens, { onFailure }) => {
    onFailure(refusal("invalid_auth"), 1);
    onFailure(new Error("HTTP 503"), 2);
    return Promise.reject(refusal("account_inactive"));
  });
  const problems: ChannelProblem[] = [];

  void startSlack({ ...context(), onProblem: (problem) => problems.push(problem) }, tokens);

  return expect.poll(() => problems).toEqual(["SECOND_KEY_REFUSED", "UNREACHABLE", "KEY_REFUSED"]);
});
