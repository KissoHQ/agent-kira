import type { ChannelProblem } from "@request-agent/core";

import type { ChannelHandler } from "./channel-handler.ts";
import type { Logger } from "./logger.ts";
import type { Stop } from "./shutdown.ts";

// What the server gives to each channel it starts.
export interface ChannelContext {
  handler: () => ChannelHandler;
  logger: Logger;
  // Registers what to do when the server stops.
  onStop: (stop: Stop) => void;
  // What was written before is left to the team, such as while the channel was unplugged. Null to go on
  // from where the agent was.
  answersSince: Date | null;
  // Files for the team the messages still without an answer, when the channel turns out to be connected to
  // another account than before. False when the server stopped first: the next start does it.
  leaveToTeam: () => Promise<boolean>;
  // Told each time the connection of the channel opens or is lost, for /ready.
  onConnection: (isConnected: boolean) => void;
  // Told each time the channel could not connect, with the reason a person can act on.
  onProblem: (problem: ChannelProblem) => void;
  // Told after each answer: the reason a person can act on when the service refused the key, or
  // undefined when the answer went out.
  onAnswer: (problem: ChannelProblem | undefined) => void;
  // Told what the channel is connected to, such as the name of the Slack workspace.
  onLabel: (label: string) => void;
}

// Starts a channel with its settings. Resolves once it is connected, whatever the number of attempts.
export type StartChannel<Settings> = (context: ChannelContext, settings: Settings) => Promise<void>;
