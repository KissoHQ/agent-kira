import { type Database, giveUpReplies, listUnhandledMessages } from "@request-agent/core";

import { createHandling } from "./reliable-handling.ts";
import { retryUntilDone } from "./retry.ts";

type Channel = Parameters<typeof listUnhandledMessages>[1];

export interface LeaveToTeamOptions {
  logger: {
    info: (message: string) => void;
    error: (message: string, error: unknown) => void;
  };
  isStopping: () => boolean;
  retryDelaysMs?: number[];
}

// A channel handles its messages, and sends its answers, only while it runs. Those it had received when it
// was unplugged go to the team, which would otherwise never see them. The answers not sent yet are given
// up: sent weeks later, when the channel is plugged in again, they would only confuse.
export async function leaveToTeam(
  db: () => Database,
  channel: Channel,
  { logger, isStopping, retryDelaysMs }: LeaveToTeamOptions,
): Promise<void> {
  async function leave(): Promise<void> {
    const unsent = await giveUpReplies(db(), channel);
    const waiting = await listUnhandledMessages(db(), channel);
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
    if (waiting.length + unsent > 0) {
      logger.info(
        `${channel} is unplugged: ${waiting.length} messages without an answer went to the team, and ${unsent} answers were not sent`,
      );
    }
  }
  await retryUntilDone(leave, {
    ...(retryDelaysMs && { delaysMs: retryDelaysMs }),
    stopped: isStopping,
    onFailure: (error) => {
      logger.error(`The messages left by ${channel} could not be given to the team`, error);
    },
  });
}
