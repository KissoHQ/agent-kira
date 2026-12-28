import {
  type Database,
  giveUpReply,
  listPendingReplies,
  listUnhandledMessages,
} from "@request-agent/core";

import { createHandling } from "./reliable-handling.ts";
import { retryUntilDone } from "./retry.ts";

type Channel = Parameters<typeof listUnhandledMessages>[1];

export interface LeaveToTeamOptions {
  logger: {
    info: (message: string) => void;
    error: (message: string, error: unknown) => void;
  };
  isStopping: () => boolean;
  // Only the messages received before then. All of them when it is not given.
  before?: Date | undefined;
  retryDelaysMs?: number[];
}

// A channel handles its messages, and sends its answers, only while it runs. Those it had received when it
// was unplugged go to the team, which would otherwise never see them. The answers not sent yet are given
// up: sent weeks later, when the channel is plugged in again, they would only confuse. False when the server stopped first.
export async function leaveToTeam(
  db: () => Database,
  channel: Channel,
  { logger, isStopping, before, retryDelaysMs }: LeaveToTeamOptions,
): Promise<boolean> {
  async function leave(): Promise<true> {
    const unsent = await listPendingReplies(db(), channel, before);
    for (const { messageId } of unsent) {
      // oxlint-disable-next-line no-await-in-loop
      await giveUpReply(db(), messageId);
    }
    const waiting = await listUnhandledMessages(db(), channel, before);
    for (const { messageId } of waiting) {
      const file = createHandling(
        db(),
        { messageId, trust: "UNVERIFIED", channelAddress: null },
        {
          handle: () => Promise.reject(new Error("The agent does not handle an unplugged channel")),
          withoutAgent: "UNPLUGGED",
        },
      );
      // One after the other: there can be many, and nobody waits for them here.
      // oxlint-disable-next-line no-await-in-loop
      await file();
    }
    if (waiting.length + unsent.length > 0) {
      logger.info(
        `${channel} was unplugged, or has another account: ${waiting.length} messages without an answer went to the team, and ${unsent.length} answers were not sent`,
      );
    }
    return true;
  }
  const isDone = await retryUntilDone(leave, {
    ...(retryDelaysMs && { delaysMs: retryDelaysMs }),
    stopped: isStopping,
    onFailure: (error) => {
      logger.error(`The messages left by ${channel} could not be given to the team`, error);
    },
  });
  return isDone === true;
}
