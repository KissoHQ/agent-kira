import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "../db/client.ts";
import { channelSettings } from "../db/schema.ts";
import type { Sealer } from "./seal.ts";

// The channels with an account to sign in to, and what an administrator gives for each one.

// Printable characters without a space, as a header of a request takes them.
const slackKeys = z.object({
  botToken: z
    .string()
    .trim()
    .max(500)
    .regex(/^xoxb-[\x21-\x7e]+$/),
  appToken: z
    .string()
    .trim()
    .max(500)
    .regex(/^xapp-[\x21-\x7e]+$/),
});
export type SlackKeys = z.infer<typeof slackKeys>;

// The name of a mail server alone: its ports are fixed, and always encrypted.
const mailHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);

const emailOptions = z.object({
  provider: z.enum(["GMAIL", "OTHER"]),
  address: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  imapHost: mailHost,
  smtpHost: mailHost,
});
export type EmailOptions = z.infer<typeof emailOptions>;

const emailKeys = z.object({ password: z.string().min(1).max(500) });
export type EmailKeys = z.infer<typeof emailKeys>;

// The ports of every mail server, always with TLS (RFC 8314). Emails leave by 587 and not 465, which
// some hosting companies block by default (https://docs.hetzner.com/cloud/servers/faq/).
export const mailPorts = { imap: 993, smtp: 587 } as const;

// TLS from the first byte on this port; on the others, the connection must switch to TLS before the
// password is given.
const implicitTlsPort = 465;

// How to protect a connection that sends emails. In clear only for a mail server on this machine, such
// as the one of the tests.
export const smtpTls = (port: number, allowClear: boolean) => ({
  secure: port === implicitTlsPort,
  requireTLS: !allowClear,
});

// The servers of Gmail (https://developers.google.com/workspace/gmail/imap/imap-smtp).
const gmail = { imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com" };

export const slackKeysInput = slackKeys;
export const emailAccountInput = z
  .discriminatedUnion("provider", [
    z.object({
      provider: z.literal("GMAIL"),
      address: emailOptions.shape.address,
      // Google shows an app password in four groups: the spaces are not part of it.
      password: z
        .string()
        .transform((value) => value.replaceAll(/\s/g, ""))
        .pipe(emailKeys.shape.password),
    }),
    z.object({
      provider: z.literal("OTHER"),
      address: emailOptions.shape.address,
      imapHost: mailHost,
      smtpHost: mailHost,
      password: emailKeys.shape.password,
    }),
  ])
  .transform(({ password, ...options }) => ({
    options: options.provider === "GMAIL" ? { ...options, ...gmail } : options,
    keys: { password },
  }));

export interface ChannelAccounts {
  SLACK: { options: Record<string, never>; keys: SlackKeys };
  EMAIL: { options: EmailOptions; keys: EmailKeys };
}
export type AccountChannel = keyof ChannelAccounts;

// The keys only open next to the options they were given with: a password never goes to another server.
export const sealingContext = (name: string, options: object) =>
  JSON.stringify([
    name,
    ...Object.entries(options).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);

const seal = <Channel extends AccountChannel>(
  sealer: Sealer,
  channel: Channel,
  { options, keys }: ChannelAccounts[Channel],
) => sealer.seal(JSON.stringify(keys), sealingContext(channel, options));

// Whether the account saved before reads the same messages: the server that sends can change.
const isSameAccount = (options: Partial<EmailOptions>) =>
  and(
    channelSettings.hasKeys,
    options.address === undefined
      ? undefined
      : sql`${channelSettings.options} ->> 'address' = ${options.address}`,
    options.imapHost === undefined
      ? undefined
      : sql`${channelSettings.options} ->> 'imapHost' = ${options.imapHost}`,
  );

// Plugs the channel in. After it was unplugged, or into another mailbox, the agent leaves to the team
// what was written before. Another Slack workspace is only known once the server connects to it.
export async function saveChannelAccount<Channel extends AccountChannel>(
  db: Database,
  sealer: Sealer,
  channel: Channel,
  account: ChannelAccounts[Channel],
  // Whether it takes the place of another account, given by the installation.
  { isAnotherAccount = false }: { isAnotherAccount?: boolean } = {},
): Promise<void> {
  const now = new Date();
  const values = {
    options: account.options,
    sealedKeys: seal(sealer, channel, account),
    updatedAt: now,
  };
  await db
    .insert(channelSettings)
    .values({ channel, ...values, answersSince: isAnotherAccount ? now : null })
    .onConflictDoUpdate({
      target: channelSettings.channel,
      set: {
        ...values,
        answersSince: sql`case when ${isSameAccount(account.options)} then ${channelSettings.answersSince} else ${now.toISOString()}::timestamptz end`,
      },
    });
}

// A new password for the mailbox saved then: what arrived meanwhile is still to be answered. False when
// someone changed or unplugged the mailbox since.
export async function renewMailboxPassword(
  db: Database,
  sealer: Sealer,
  account: ChannelAccounts["EMAIL"],
  savedAt: Date,
): Promise<boolean> {
  const renewed = await db
    .update(channelSettings)
    .set({ sealedKeys: seal(sealer, "EMAIL", account), updatedAt: new Date() })
    .where(
      and(
        eq(channelSettings.channel, "EMAIL"),
        eq(channelSettings.updatedAt, savedAt),
        channelSettings.hasKeys,
      ),
    )
    .returning({ channel: channelSettings.channel });
  return renewed.length > 0;
}

// The keys are erased, and the settings of the installation do not take over.
export async function unplugChannel(db: Database, channel: AccountChannel): Promise<void> {
  const values = { options: {}, sealedKeys: null, updatedAt: new Date() };
  await db
    .insert(channelSettings)
    .values({ channel, ...values })
    .onConflictDoUpdate({ target: channelSettings.channel, set: values });
}

export interface SavedChannel {
  channel: AccountChannel;
  updatedAt: Date;
  // Undefined when the channel was unplugged.
  email: EmailOptions | undefined;
}

// What the web interface can know: never the keys.
export async function listSavedChannels(db: Database): Promise<SavedChannel[]> {
  const rows = await db
    .select({
      channel: channelSettings.channel,
      options: channelSettings.options,
      updatedAt: channelSettings.updatedAt,
    })
    .from(channelSettings)
    .orderBy(asc(channelSettings.channel));
  return rows.flatMap(({ channel, options, updatedAt }) =>
    channel === "WIDGET"
      ? []
      : [{ channel, updatedAt, email: emailOptions.safeParse(options).data }],
  );
}

export type OpenedAccount<Channel extends AccountChannel> =
  | {
      kind: "ACCOUNT";
      updatedAt: Date;
      // What was written before is left to the team.
      answersSince: Date | null;
      account: ChannelAccounts[Channel];
    }
  | { kind: "UNPLUGGED"; updatedAt: Date }
  // Sealed with another secret than the one of this installation, or not as they should be.
  | { kind: "UNREADABLE"; updatedAt: Date };

export interface OpenedAccounts {
  SLACK?: OpenedAccount<"SLACK">;
  EMAIL?: OpenedAccount<"EMAIL">;
}

// For the server, the only one that can read the keys. A channel without a saved row is left out.
export async function openChannelAccounts(
  db: Database,
  sealer: Sealer | undefined,
): Promise<OpenedAccounts> {
  const rows = await db.select().from(channelSettings);
  const accounts: OpenedAccounts = {};
  for (const { channel, options, sealedKeys, ...dates } of rows) {
    if (channel === "SLACK") {
      accounts.SLACK = opened<"SLACK">(sealedKeys, dates, () => {
        const keys = openKeys(sealer, sealedKeys, sealingContext(channel, {}), slackKeys);
        return keys && { options: {}, keys };
      });
    } else if (channel === "EMAIL") {
      accounts.EMAIL = opened<"EMAIL">(sealedKeys, dates, () => {
        const { data } = emailOptions.safeParse(options);
        const keys = data && openKeys(sealer, sealedKeys, sealingContext(channel, data), emailKeys);
        return data && keys && { options: data, keys };
      });
    }
  }
  return accounts;
}

function opened<Channel extends AccountChannel>(
  sealedKeys: string | null,
  { updatedAt, answersSince }: { updatedAt: Date; answersSince: Date | null },
  read: () => ChannelAccounts[Channel] | undefined,
): OpenedAccount<Channel> {
  if (sealedKeys === null) {
    return { kind: "UNPLUGGED", updatedAt };
  }
  const account = read();
  return account === undefined
    ? { kind: "UNREADABLE", updatedAt }
    : { kind: "ACCOUNT", updatedAt, answersSince, account };
}

export function openKeys<Keys>(
  sealer: Sealer | undefined,
  sealedKeys: string | null,
  context: string,
  schema: z.ZodType<Keys>,
): Keys | undefined {
  const text = sealedKeys === null ? undefined : sealer?.open(sealedKeys, context);
  return text === undefined ? undefined : schema.safeParse(JSON.parse(text)).data;
}
