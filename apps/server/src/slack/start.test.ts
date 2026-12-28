import {
  type ChannelProblem,
  getSlackCursor,
  markHandled,
  saveSlackCursor,
  storeInboundMessage,
} from "@request-agent/core";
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
  answersSince: null,
  leaveToTeam: () => Promise.resolve(true),
  onProblem: () => {},
  onAnswer: () => {},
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
  const leaveToTeam = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));

  await startSlack(
    {
      ...context(),
      leaveToTeam,
      onConnection: (state) => states.push(state),
      onLabel: (l) => labels.push(l),
    },
    tokens,
  );

  expect(labels).toEqual(["Exemple"]);
  expect(leaveToTeam).not.toHaveBeenCalled();
  expect(states).toEqual([true]);
  // The first reading keeps the time of the connection.
  await expect.poll(() => getSlackCursor(getServerDatabase(), teamId)).toEqual(expect.any(Date));
});

const refusal = (error: string) =>
  Object.assign(new Error(error), { code: "slack_webapi_platform_error", data: { error } });

it("tells that Slack refuses the first key as an answer is sent, though the connection is open", async () => {
  const db = getServerDatabase();
  const { messageId } = await storeInboundMessage(db, {
    channel: "SLACK",
    conversationExternalId: "C1:1",
    externalId: "C1:1",
    sender: "U1",
    bodyText: "Bonjour",
    raw: {
      type: "app_mention",
      channel: "C1",
      ts: "1",
      user: "U1",
      team: teamId,
      text: `<@${botUserId}> Bonjour`,
    },
    sentAt: new Date(),
  });
  await markHandled(db, messageId, "Bien reçu.");
  const stops: (() => unknown)[] = [];
  vi.mocked(connectSlack).mockImplementation((_tokens, { onConnection }) =>
    Promise.resolve({
      events: { on: () => {} },
      web: {
        postInThread: () => Promise.reject(refusal("token_revoked")),
        findInThread: () => Promise.resolve(undefined),
        addReaction: () => Promise.resolve(),
      },
      history: nothingWritten,
      botUserId,
      teamId,
      teamName: undefined,
      start: () => {
        onConnection(true);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    }),
  );
  const answers: (ChannelProblem | undefined)[] = [];

  await startSlack(
    { ...context(), onStop: (stop) => stops.push(stop), onAnswer: (p) => answers.push(p) },
    tokens,
  );

  await expect.poll(() => answers[0]).toBe("KEY_REFUSED");
  await Promise.all(stops.map((stop) => stop()));
});

it("starts afresh in another workspace, even one it was connected to before", async () => {
  const db = getServerDatabase();
  const longAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  await saveSlackCursor(db, teamId, longAgo);
  await saveSlackCursor(db, "T2", new Date(Date.now() - 60_000));
  vi.mocked(connectSlack).mockResolvedValue({
    events: { on: () => {} },
    web: {
      postInThread: () => Promise.reject(new Error("Nothing to post")),
      findInThread: () => Promise.resolve(undefined),
      addReaction: () => Promise.resolve(),
    },
    history: nothingWritten,
    botUserId,
    teamId,
    teamName: undefined,
    start: () => Promise.resolve(),
    close: () => Promise.resolve(),
  });
  const leaveToTeam = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));

  // The server stops before the messages of the other workspace went to the team: nothing changes.
  await startSlack({ ...context(), leaveToTeam: () => Promise.resolve(false) }, tokens);
  expect(await getSlackCursor(db, teamId)).toEqual(longAgo);

  await startSlack({ ...context(), leaveToTeam }, tokens);
  const cursor = await getSlackCursor(db, teamId);
  expect(Date.now() - Number(cursor)).toBeLessThan(60_000);
  // The next start is in the same workspace.
  await startSlack({ ...context(), leaveToTeam }, tokens);

  expect(leaveToTeam).toHaveBeenCalledTimes(1);
});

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
