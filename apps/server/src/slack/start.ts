import {
  type ChannelProblem,
  describeError,
  isRefusedSlackKey,
  lastSlackWorkspace,
  saveSlackCursor,
} from "@request-agent/core";

import type { ChannelContext } from "../channel.ts";
import type { SlackTokens } from "../config.ts";
import { retryUntilDone } from "../retry.ts";
import { type SlackAdapter, startSlackAdapter } from "./adapter.ts";
import { connectSlack } from "./connect.ts";
import { isPermanentSlackError, refusalOf } from "./errors.ts";

// Connects the agent to Slack.
export async function startSlack(
  {
    handler,
    logger,
    onStop,
    answersSince,
    leaveToTeam,
    onConnection,
    onProblem,
    onAnswer,
    onLabel,
  }: ChannelContext,
  tokens: SlackTokens,
): Promise<void> {
  const { db, handle } = handler();
  // Slack may be unreachable when the server starts, such as after a restart of the machine: the
  // channel keeps trying instead of staying off until the next restart.
  const onFailure =
    (step: string, refused: ChannelProblem) => (error: unknown, attempt: number) => {
      logger.error(`Slack could not ${step}, attempt ${attempt}`, { error: describeError(error) });
      onProblem(isRefusedSlackKey(refusalOf(error)) ? refused : "UNREACHABLE");
    };
  let adapter: SlackAdapter | undefined;
  const connection = {
    onConnection: (isConnected: boolean) => {
      onConnection(isConnected);
      if (isConnected) {
        adapter?.connected();
      }
    },
    onFailure: onFailure("open its connection", "SECOND_KEY_REFUSED"),
  };
  const slack = await retryUntilDone(() => connectSlack(tokens, connection), {
    onFailure: onFailure("check the bot token", "KEY_REFUSED"),
  });
  if (slack === undefined) {
    return;
  }
  if (slack.teamName !== undefined) {
    onLabel(slack.teamName);
  }
  onStop(() => slack.close());
  // Another workspace than last time: its people are not the ones who wait for an answer, and what was
  // written in this one meanwhile was not for the agent.
  const isReady = await retryUntilDone(
    async () => {
      const lastWorkspace = await lastSlackWorkspace(db);
      if (lastWorkspace === undefined || lastWorkspace === slack.teamId) {
        return true;
      }
      if (!(await leaveToTeam())) {
        return false;
      }
      await saveSlackCursor(db, slack.teamId, new Date());
      return true;
    },
    {
      onFailure: (error) => {
        logger.error("The last Slack workspace could not be read, tried again later", {
          error: describeError(error),
        });
      },
    },
  );
  // The server stops: the next start gives the messages to the team, then goes on here.
  if (isReady !== true) {
    return;
  }
  adapter = await startSlackAdapter({
    events: slack.events,
    web: {
      ...slack.web,
      // The connection only shows that the second key works: the first one is used to answer.
      postInThread: async (answer) => {
        try {
          const posted = await slack.web.postInThread(answer);
          onAnswer(undefined);
          return posted;
        } catch (error) {
          if (isRefusedSlackKey(refusalOf(error)) && !isPermanentSlackError(error)) {
            onAnswer("KEY_REFUSED");
          }
          throw error;
        }
      },
    },
    answersSince,
    history: slack.history,
    db,
    botUserId: slack.botUserId,
    teamId: slack.teamId,
    handle,
    logger: {
      info: (message) => {
        logger.info(message);
      },
      error: (message, error) => {
        logger.error(message, { error: describeError(error) });
      },
    },
    onStop,
  });
  await slack.start();
}
