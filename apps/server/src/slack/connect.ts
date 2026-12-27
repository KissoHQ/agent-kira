import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";

import { retryUntilDone } from "../retry.ts";
import type { SlackEventSource, SlackWebApi } from "./adapter.ts";

export interface SlackConnection {
  events: SlackEventSource;
  web: SlackWebApi;
  botUserId: string;
  teamId: string;
  // Resolves once connected, whatever the number of attempts. The connection is then opened again each
  // time it is lost, until it is closed.
  start: () => Promise<void>;
  close: () => Promise<void>;
}

export interface ConnectionEvents {
  onConnection: (isConnected: boolean) => void;
  onFailure: (error: unknown, attempt: number) => void;
}

// What is used of the client of Socket Mode, so tests can replace it.
export interface Socket {
  on: (event: "connected" | "disconnected", listener: () => void) => unknown;
  start: () => Promise<unknown>;
  disconnect: () => Promise<void>;
}

// Slack reads <, > and & as the start of a mention, a link or an entity: the answer is escaped, as
// Slack documents, so a text written by the model cannot notify a whole channel with <!channel> or
// hide a link behind a label.
export function escapeForSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const slackCallTimeoutMs = 30_000;

// Keeps the connection open. The client can do it itself, but an attempt that Slack refuses then
// fails without anyone to catch it, which stops the whole server.
export function keepConnected(
  socket: Socket,
  events: ConnectionEvents,
  delaysMs?: number[],
): Pick<SlackConnection, "start" | "close"> {
  let isConnected = false;
  let isClosed = false;

  async function open(): Promise<void> {
    await retryUntilDone(() => socket.start(), {
      // The client gives no reason when the connection closes before it is ready.
      onFailure: (error, attempt) => {
        events.onFailure(
          error ?? new Error("Slack closed the connection before it was ready"),
          attempt,
        );
      },
      delaysMs,
      stopped: () => isClosed,
    });
  }

  socket.on("connected", () => {
    isConnected = true;
    events.onConnection(true);
  });
  // Slack itself closes a connection every few hours, and asks for a new one.
  socket.on("disconnected", () => {
    if (isConnected && !isClosed) {
      isConnected = false;
      events.onConnection(false);
      void open();
    }
  });
  return {
    start: open,
    close: async () => {
      isClosed = true;
      if (isConnected) {
        await socket.disconnect();
      }
    },
  };
}

type ClientOptions = NonNullable<ConstructorParameters<typeof WebClient>[1]>;

// The client of Socket Mode, which leaves the reconnections to keepConnected.
export const openSocket = (appToken: string, clientOptions: ClientOptions) =>
  new SocketModeClient({ appToken, autoReconnectEnabled: false, clientOptions });

// Opens the Socket Mode connection: the server connects to Slack, so no public address is needed.
// Events arrive on a connection authenticated by the app token, so their sender is the Slack user.
export async function connectSlack(
  tokens: { appToken: string; botToken: string },
  events: ConnectionEvents,
): Promise<SlackConnection> {
  // No retry and a bounded wait inside a call: the answers are sent one at a time, and the delivery
  // of the server tries again later. The default of the client tries for about 30 minutes, with no
  // limit on one call, which would hold every other Slack message during an outage of Slack.
  const clientOptions = { timeout: slackCallTimeoutMs, retryConfig: { retries: 0 } };
  const client = new WebClient(tokens.botToken, clientOptions);
  const identity = await client.auth.test();
  if (identity.user_id === undefined || identity.team_id === undefined) {
    throw new Error("Slack did not return the identity of the bot");
  }
  const socket = openSocket(tokens.appToken, clientOptions);
  return {
    botUserId: identity.user_id,
    teamId: identity.team_id,
    events: {
      on: (type, listener) => {
        socket.on(type, listener);
      },
    },
    web: {
      postInThread: async ({ channel, threadTs, text }) => {
        const message = { channel, thread_ts: threadTs, text: escapeForSlack(text) };
        // This is the Slack Web API method, not the browser's window.postMessage the rule is about.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin
        const posted = await client.chat.postMessage(message);
        if (posted.ts === undefined) {
          throw new Error("Slack did not return the timestamp of the posted message");
        }
        return { ts: posted.ts };
      },
      addReaction: async ({ channel, ts, name }) => {
        await client.reactions.add({ channel, timestamp: ts, name });
      },
    },
    ...keepConnected(socket, events),
  };
}
