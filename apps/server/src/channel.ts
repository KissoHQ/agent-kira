import type { ChannelHandler } from "./channel-handler.ts";
import type { Logger } from "./logger.ts";
import type { Stop } from "./shutdown.ts";

// What the server gives to each channel it starts.
export interface ChannelContext {
  handler: () => ChannelHandler;
  logger: Logger;
  // Registers what to do when the server stops.
  onStop: (stop: Stop) => void;
  // Told each time the connection of the channel opens or is lost, for /ready.
  onConnection: (isConnected: boolean) => void;
}

// Starts a channel when it is configured. Returns false otherwise, so the server runs without it.
export type StartChannel = (context: ChannelContext) => Promise<boolean>;
