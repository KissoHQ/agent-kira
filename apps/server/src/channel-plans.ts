import { type Database, openChannelAccounts, openWidget, type Sealer } from "@request-agent/core";

import {
  type EmailEnv,
  loadEmailEnv,
  loadSlackTokens,
  type SlackTokens,
  type WidgetEnv,
  widgetEnvWith,
} from "./config.ts";

// What the server does with one channel.
export interface ChannelPlan<Settings> {
  // Undefined when the channel is off, or when its settings cannot be used.
  settings: Settings | undefined;
  // Where the settings come from: the web interface, or the environment of the installation.
  source: "SITE" | "INSTALLATION" | null;
  // Of the settings saved in the web interface.
  settingsAt: Date | null;
  // Why the settings cannot be used.
  failure?: Error;
}

export interface ChannelPlans {
  SLACK: ChannelPlan<SlackTokens>;
  EMAIL: ChannelPlan<EmailEnv>;
  WIDGET: ChannelPlan<WidgetEnv>;
}

// The TLS ports of every mail server (RFC 8314).
const imapsPort = 993;
const submissionsPort = 465;
// The name Gmail writes in the result of its checks of the sender (decision 006).
const gmailAuthservId = "mx.google.com";

const unreadableKeys = () =>
  new Error(
    "The keys saved in the web interface cannot be read: SETTINGS_SECRET is missing or changed",
  );

// What was saved in the web interface wins, an unplugged channel included. Otherwise, the settings of
// the installation apply, as before there was a page for them.
function planOf<Account, Settings>(
  saved:
    | { kind: "ACCOUNT"; updatedAt: Date; account: Account }
    | { kind: "UNPLUGGED" | "UNREADABLE"; updatedAt: Date }
    | undefined,
  toSettings: (account: Account) => Settings,
  installed: Settings | undefined,
): ChannelPlan<Settings> {
  if (saved === undefined) {
    const source = installed === undefined ? null : "INSTALLATION";
    return { settings: installed, source, settingsAt: null };
  }
  const plan = { source: "SITE", settingsAt: saved.updatedAt, settings: undefined } as const;
  if (saved.kind === "ACCOUNT") {
    return { ...plan, settings: toSettings(saved.account) };
  }
  return saved.kind === "UNPLUGGED" ? plan : { ...plan, failure: unreadableKeys() };
}

async function widgetPlan(
  db: Database,
  sealer: Sealer | undefined,
  source: NodeJS.ProcessEnv,
): Promise<ChannelPlan<WidgetEnv>> {
  const saved = await openWidget(db, sealer);
  const plan = {
    source: saved.origins.length > 0 ? ("SITE" as const) : ("INSTALLATION" as const),
    settingsAt: null,
  };
  try {
    const settings = widgetEnvWith(saved, source);
    if (settings === undefined) {
      return { ...plan, source: null, settings };
    }
    // The widget runs, but the people of these applications are not recognized.
    return { ...plan, settings, ...(saved.unreadable.length > 0 && { failure: unreadableKeys() }) };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    return { ...plan, settings: undefined, failure };
  }
}

export async function loadChannelPlans(
  db: Database,
  sealer: Sealer | undefined,
  source: NodeJS.ProcessEnv = process.env,
): Promise<ChannelPlans> {
  const [saved, widget] = await Promise.all([
    openChannelAccounts(db, sealer),
    widgetPlan(db, sealer, source),
  ]);
  return {
    SLACK: planOf(saved.SLACK, ({ keys }) => keys, loadSlackTokens(source)),
    EMAIL: planOf(
      saved.EMAIL,
      ({ options, keys }): EmailEnv => ({
        EMAIL_USER: options.address,
        EMAIL_PASSWORD: keys.password,
        EMAIL_ADDRESS: options.address,
        EMAIL_IMAP_HOST: options.imapHost,
        EMAIL_IMAP_PORT: imapsPort,
        EMAIL_SMTP_HOST: options.smtpHost,
        EMAIL_SMTP_PORT: submissionsPort,
        EMAIL_SECURE: true,
        // Nobody can tell this name for another provider: its senders stay unverified.
        EMAIL_TRUSTED_AUTHSERV_ID: options.provider === "GMAIL" ? gmailAuthservId : undefined,
        EMAIL_TRUST_LOCAL_SENDERS: false,
      }),
      loadEmailEnv(source),
    ),
    WIDGET: widget,
  };
}

const isOn = ({ settings }: ChannelPlan<unknown>) => settings !== undefined;

// Whether the server has to start again to use the new plans. The widget takes its new sites and keys
// while it runs, and only has to start or to stop.
export function needsRestart(current: ChannelPlans, next: ChannelPlans): boolean {
  return (
    current.SLACK.settingsAt?.getTime() !== next.SLACK.settingsAt?.getTime() ||
    current.EMAIL.settingsAt?.getTime() !== next.EMAIL.settingsAt?.getTime() ||
    isOn(current.WIDGET) !== isOn(next.WIDGET)
  );
}
