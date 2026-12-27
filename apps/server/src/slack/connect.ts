import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { z } from "zod";

import { retryUntilDone } from "../retry.ts";
import type { SlackEventSource, SlackWebApi } from "./adapter.ts";
import type { SlackChannel, SlackHistory } from "./catch-up.ts";
import { isMissingRight, isUnknownPerson, isUnreadableHere } from "./errors.ts";

export interface SlackConnection {
  events: SlackEventSource;
  web: SlackWebApi;
  history: SlackHistory;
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

// As many as Slack recommends to ask for at once.
const pageSize = 200;

// Beyond the time of now, as the clocks of Slack and of this server can differ.
const oneDayMs = 24 * 60 * 60 * 1000;

// Slack writes a time in seconds, with microseconds after the dot.
const slackTime = (date: Date) => (date.getTime() / 1000).toFixed(6);

interface Page {
  response_metadata?: { next_cursor?: string };
}

// Reads a list page after page, to its end or until the caller stops.
async function* everyPage<Answer extends Page, Item>(
  read: (cursor: { cursor?: string }) => Promise<Answer>,
  itemsOf: (answer: Answer) => Item[] | undefined,
): AsyncGenerator<Item[]> {
  let cursor: string | undefined;
  do {
    // oxlint-disable-next-line no-await-in-loop
    const answer = await read(cursor === undefined ? {} : { cursor });
    yield itemsOf(answer) ?? [];
    // Empty on the last page.
    cursor = answer.response_metadata?.next_cursor || undefined;
  } while (cursor !== undefined);
}

// Reads again what was written in Slack.
export function slackHistory(client: WebClient): SlackHistory {
  return {
    channels: async () => {
      const channels: SlackChannel[] = [];
      const pages = everyPage(
        (page) =>
          client.users.conversations({
            types: "public_channel,private_channel,mpim,im",
            exclude_archived: true,
            limit: pageSize,
            ...page,
          }),
        (answer) => answer.channels,
      );
      try {
        for await (const page of pages) {
          for (const channel of page) {
            if (channel.id !== undefined) {
              channels.push({
                id: channel.id,
                isDirect: channel.is_im === true,
                // One that was shared before can still hold messages of the others.
                isInternal:
                  channel.is_shared === false &&
                  channel.is_ext_shared === false &&
                  !channel.unlinked,
              });
            }
          }
        }
        return channels;
      } catch (error) {
        if (isMissingRight(error)) {
          return undefined;
        }
        throw error;
      }
    },
    messages: (channel, since) => {
      const latest = slackTime(new Date(Date.now() + oneDayMs));
      return everyPage(
        (page) =>
          client.conversations.history({
            channel,
            oldest: slackTime(since),
            // Without an end, Slack gives the pages from the oldest to the newest, whatever it
            // documents (tried on 2026-12-27).
            latest,
            limit: pageSize,
            ...page,
          }),
        (answer) => answer.messages,
      );
    },
    replies: (channel, threadTs, since) =>
      everyPage(
        (page) =>
          client.conversations.replies({
            channel,
            ts: threadTs,
            oldest: slackTime(since),
            limit: pageSize,
            ...page,
          }),
        (answer) => answer.messages,
      ),
    teamOf: async (user) => {
      try {
        return (await client.users.info({ user })).user?.team_id;
      } catch (error) {
        if (isUnknownPerson(error)) {
          return undefined;
        }
        throw error;
      }
    },
  };
}

// The name of the metadata of an answer. Any app of the workspace can read them: they only hold an
// internal ID.
const answerMark = "kira_answer";

const answerOf = z.object({
  user: z.string(),
  ts: z.string(),
  metadata: z.object({
    event_type: z.literal(answerMark),
    event_payload: z.object({ message_id: z.string() }),
  }),
});

// Posts the answers with one client, and finds them again with another.
export function slackWebApi(
  { client, finder }: { client: WebClient; finder: WebClient },
  botUserId: string,
): SlackWebApi {
  return {
    postInThread: async ({ channel, threadTs, messageId, text }) => {
      const message = {
        channel,
        thread_ts: threadTs,
        text: escapeForSlack(text),
        metadata: { event_type: answerMark, event_payload: { message_id: messageId } },
      };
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
    findInThread: async ({ channel, threadTs, messageId, since }) => {
      const pages = everyPage(
        (page) =>
          finder.conversations.replies({
            channel,
            ts: threadTs,
            oldest: since,
            include_all_metadata: true,
            limit: pageSize,
            ...page,
          }),
        (answer) => answer.messages,
      );
      try {
        for await (const replies of pages) {
          for (const reply of replies) {
            const { data } = answerOf.safeParse(reply);
            // Another app could write the same metadata.
            if (data?.user === botUserId && data.metadata.event_payload.message_id === messageId) {
              return { ts: data.ts };
            }
          }
        }
      } catch (error) {
        // Nothing can be found there. Posting tells whether the answer can still go out.
        if (!isUnreadableHere(error)) {
          throw error;
        }
      }
      return undefined;
    },
  };
}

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
  // A client of its own: when Slack asks for a pause, a client holds all its calls, and reading must not
  // hold the answers. It then goes on by itself.
  const reader = new WebClient(tokens.botToken, { ...clientOptions, retryConfig: { retries: 3 } });
  // Looking for an answer in its thread does not wait for the end of a pause either: the answer is tried
  // again later, and the others go out.
  const finder = new WebClient(tokens.botToken, {
    ...clientOptions,
    rejectRateLimitedCalls: true,
  });
  return {
    history: slackHistory(reader),
    botUserId: identity.user_id,
    teamId: identity.team_id,
    events: {
      on: (type, listener) => {
        socket.on(type, listener);
      },
    },
    web: slackWebApi({ client, finder }, identity.user_id),
    ...keepConnected(socket, events),
  };
}
