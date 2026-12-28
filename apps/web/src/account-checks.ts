import {
  type ChannelAccounts,
  isRefusedMailbox,
  isRefusedSlackKey,
  type Result,
  type SlackKeys,
} from "@request-agent/core";
import { ImapFlow } from "imapflow";
import { z } from "zod";

import { createMailer, isSignInRefused, type MailerSettings } from "./mailer.ts";

// Tries the keys that an administrator gives before they are saved: a wrong one never replaces the one in
// use. Nothing is read, sent or answered.

export type SlackProblem = "KEY_REFUSED" | "SECOND_KEY_REFUSED" | "OTHER_APP" | "UNREACHABLE";
export type SenderProblem = "SENDING_REFUSED" | "SENDING_UNREACHABLE";
export type MailboxProblem = "MAILBOX_REFUSED" | "MAILBOX_UNREACHABLE" | SenderProblem;

export interface AccountChecks {
  slack: (keys: SlackKeys) => Promise<Result<undefined, SlackProblem>>;
  // Tells how many unread emails wait in the mailbox: KIRA answers them once connected.
  mailbox: (
    account: ChannelAccounts["EMAIL"],
  ) => Promise<Result<{ unread: number }, MailboxProblem>>;
  sender: (settings: MailerSettings) => Promise<Result<undefined, SenderProblem>>;
}

export interface AccountCheckOptions {
  // Logs what the person is told in other words.
  onError: (error: unknown) => void;
  slackApi?: string;
  // The ports and the TLS of every mail server, but for the ones of the tests on this machine.
  imapPort?: number;
  smtpPort?: number;
  allowClear?: boolean;
  timeoutMs?: number;
}

const imapsPort = 993;
export const submissionsPort = 465;
const defaultTimeoutMs = 10_000;

// Every method of Slack answers with ok, then the reason of a refusal
// (https://docs.slack.dev/apis/web-api/#responses).
const slackAnswer = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  bot_id: z.string().optional(),
  bot: z.object({ app_id: z.string() }).optional(),
});
type SlackAnswer = z.infer<typeof slackAnswer>;

// The app an app-level token belongs to, as Slack writes it in the token. Left alone when it does not
// look so any more.
const appOfToken = /^xapp-\d+-(A[A-Z0-9]+)-/;

export function createAccountChecks(options: AccountCheckOptions): AccountChecks {
  const { onError, slackApi = "https://slack.com/api/", allowClear = false } = options;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

  async function callSlack(method: string, key: string, body = {}): Promise<SlackAnswer> {
    const response = await fetch(new URL(method, slackApi), {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return slackAnswer.parse(await response.json());
  }

  // A key that Slack does not take is refused. Anything else, such as too many calls, passes by itself.
  function slackFailure(
    method: string,
    { error }: SlackAnswer,
    refused: SlackProblem,
  ): { ok: false; error: SlackProblem } {
    onError(new Error(`Slack answered ${error ?? "no reason"} to ${method}`));
    return { ok: false, error: isRefusedSlackKey(error) ? refused : "UNREACHABLE" };
  }

  async function slack({ botToken, appToken }: SlackKeys): ReturnType<AccountChecks["slack"]> {
    try {
      const bot = await callSlack("auth.test", botToken);
      if (!bot.ok) {
        return slackFailure("auth.test", bot, "KEY_REFUSED");
      }
      // Gives an address to connect to, and opens no connection.
      const app = await callSlack("apps.connections.open", appToken);
      if (!app.ok) {
        return slackFailure("apps.connections.open", app, "SECOND_KEY_REFUSED");
      }
      // Two right keys of two apps would connect, and never receive a message.
      const expected = appOfToken.exec(appToken)?.[1];
      const known = await callSlack("bots.info", botToken, bot.bot_id && { bot: bot.bot_id });
      const actual = known.bot?.app_id;
      return expected !== undefined && actual !== undefined && actual !== expected
        ? { ok: false, error: "OTHER_APP" }
        : { ok: true, value: undefined };
    } catch (error) {
      onError(error);
      return { ok: false, error: "UNREACHABLE" };
    }
  }

  async function sender(settings: MailerSettings): ReturnType<AccountChecks["sender"]> {
    try {
      await createMailer(settings).check();
      return { ok: true, value: undefined };
    } catch (error) {
      onError(error);
      return {
        ok: false,
        error: isSignInRefused(error) ? "SENDING_REFUSED" : "SENDING_UNREACHABLE",
      };
    }
  }

  async function unreadOf({ options: given, keys }: ChannelAccounts["EMAIL"]): Promise<number> {
    const client = new ImapFlow({
      host: given.imapHost,
      port: options.imapPort ?? imapsPort,
      secure: !allowClear,
      auth: { user: given.address, pass: keys.password },
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      disableAutoIdle: true,
      logger: false,
    });
    // Without a listener, a connection lost after the sign-in would stop the process.
    client.on("error", onError);
    try {
      await client.connect();
      const status = await client.status("INBOX", { unseen: true });
      if (status === false || status.unseen === undefined) {
        throw new Error("The mail server does not tell how many emails are unread");
      }
      return status.unseen;
    } finally {
      client.close();
    }
  }

  async function mailbox(account: ChannelAccounts["EMAIL"]): ReturnType<AccountChecks["mailbox"]> {
    let unread: number;
    try {
      unread = await unreadOf(account);
    } catch (error) {
      onError(error);
      return {
        ok: false,
        error: isRefusedMailbox(error) ? "MAILBOX_REFUSED" : "MAILBOX_UNREACHABLE",
      };
    }
    // KIRA answers from the same address.
    const { address, smtpHost } = account.options;
    const sending = await sender({
      host: smtpHost,
      port: options.smtpPort ?? submissionsPort,
      user: address,
      password: account.keys.password,
      from: address,
      allowClear,
    });
    return sending.ok ? { ok: true, value: { unread } } : sending;
  }

  return { slack, mailbox, sender };
}
