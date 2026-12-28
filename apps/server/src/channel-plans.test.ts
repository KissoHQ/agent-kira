import {
  addWidgetSite,
  createSealer,
  emailAccountInput,
  listProjectRows,
  listWidgetSites,
  removeWidgetSite,
  renewWidgetKey,
  saveChannelAccount,
  unplugChannel,
} from "@request-agent/core";
import {
  seedDatabase,
  useAppTestDatabase,
  useServerTestDatabase,
  useTestDatabase,
} from "@request-agent/core/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { loadChannelPlans, needsRestart } from "./channel-plans.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const sealer = createSealer("s".repeat(32));
const installed = {
  SLACK_BOT_TOKEN: "xoxb-installed",
  SLACK_APP_TOKEN: "xapp-installed",
  WIDGET_ALLOWED_ORIGINS: "https://portal.example.com",
  ATTACHMENTS_DIR: "/data/attachments",
};
const slack = { options: {}, keys: { botToken: "xoxb-site", appToken: "xapp-site" } };
const load = (source: NodeJS.ProcessEnv = {}, given = sealer) =>
  loadChannelPlans(getServerDatabase(), given, source);

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function portalId(): Promise<string> {
  const rows = await listProjectRows(getAppDatabase());
  return rows.find(({ key }) => key === "PORTAL")?.id ?? "";
}

async function saveMailbox(account: object) {
  await saveChannelAccount(
    getAppDatabase(),
    sealer,
    "EMAIL",
    emailAccountInput.parse({ address: "demandes@exemple.fr", password: "secret", ...account }),
  );
  return (await load()).EMAIL.settings;
}

describe("loadChannelPlans", () => {
  it("keeps the settings of the installation until the web interface has some, without a secret", async () => {
    const plans = await loadChannelPlans(getServerDatabase(), undefined, installed);

    expect(plans.SLACK).toEqual({
      settings: { botToken: "xoxb-installed", appToken: "xapp-installed" },
      source: "INSTALLATION",
      settingsAt: null,
      answersSince: null,
    });
    expect(plans.EMAIL).toEqual({
      settings: undefined,
      source: null,
      settingsAt: null,
      answersSince: null,
    });
    expect(plans.WIDGET).toMatchObject({
      source: "INSTALLATION",
      settings: { WIDGET_ALLOWED_ORIGINS: ["https://portal.example.com"] },
    });
  });

  it("prefers what the web interface saved, a channel unplugged there included", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    expect((await load(installed)).SLACK).toEqual({
      settings: slack.keys,
      source: "SITE",
      settingsAt: expect.any(Date),
      answersSince: null,
    });

    await unplugChannel(getAppDatabase(), "SLACK");
    expect((await load(installed)).SLACK).toEqual({
      settings: undefined,
      source: "SITE",
      settingsAt: expect.any(Date),
      answersSince: null,
    });
  });

  it("reaches a mailbox over TLS, and verifies the senders on Gmail only", async () => {
    expect(await saveMailbox({ provider: "GMAIL" })).toEqual({
      EMAIL_USER: "demandes@exemple.fr",
      EMAIL_PASSWORD: "secret",
      EMAIL_ADDRESS: "demandes@exemple.fr",
      EMAIL_IMAP_HOST: "imap.gmail.com",
      EMAIL_IMAP_PORT: 993,
      EMAIL_SMTP_HOST: "smtp.gmail.com",
      EMAIL_SMTP_PORT: 465,
      EMAIL_SECURE: true,
      EMAIL_TRUSTED_AUTHSERV_ID: "mx.google.com",
      EMAIL_TRUST_LOCAL_SENDERS: false,
    });
    const other = { provider: "OTHER", imapHost: "imap.exemple.fr", smtpHost: "smtp.exemple.fr" };
    expect(await saveMailbox(other)).toMatchObject({
      EMAIL_IMAP_HOST: "imap.exemple.fr",
      EMAIL_SMTP_HOST: "smtp.exemple.fr",
      EMAIL_SECURE: true,
      EMAIL_TRUSTED_AUTHSERV_ID: undefined,
    });
  });

  it("leaves the other channels alone when the keys of one cannot be read", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);

    const plans = await load(installed, createSealer("t".repeat(32)));

    expect(plans.SLACK).toMatchObject({ settings: undefined, failure: { problem: "UNREADABLE" } });
    expect(plans.WIDGET.settings).toBeDefined();
    expect(plans.WIDGET.failure).toBeUndefined();
  });

  it("runs the widget with a key it cannot read, and tells it", async () => {
    const projectId = await portalId();
    await addWidgetSite(getAppDatabase(), { projectId, origin: "https://un.exemple.fr" });
    await renewWidgetKey(getAppDatabase(), createSealer("t".repeat(32)), projectId);

    const { WIDGET } = await load(installed);

    expect(WIDGET.settings).toBeDefined();
    expect(WIDGET.failure?.error.message).toContain("SETTINGS_SECRET");
  });

  it("tells a widget that has a site and no folder for its files, without failing", async () => {
    const origin = "https://portail.exemple.fr";
    await addWidgetSite(getAppDatabase(), { projectId: await portalId(), origin });

    const { WIDGET } = await load();

    expect(WIDGET.settings).toBeUndefined();
    expect(WIDGET.failure?.problem).toBe("INVALID_SETTINGS");
    expect(WIDGET.failure?.error.message).toContain("ATTACHMENTS_DIR");
  });

  it("uses the mailbox of the installation until the web interface has one, unplugged included", async () => {
    const mailbox = {
      EMAIL_USER: "agent@exemple.fr",
      EMAIL_PASSWORD: "installed",
      EMAIL_ADDRESS: "agent@exemple.fr",
      EMAIL_IMAP_HOST: "imap.exemple.fr",
      EMAIL_IMAP_PORT: "993",
      EMAIL_SMTP_HOST: "smtp.exemple.fr",
      EMAIL_SMTP_PORT: "465",
    };
    expect((await load(mailbox)).EMAIL).toMatchObject({
      source: "INSTALLATION",
      settings: { EMAIL_ADDRESS: "agent@exemple.fr" },
    });

    await saveMailbox({ provider: "GMAIL" });
    expect((await load(mailbox)).EMAIL).toMatchObject({
      source: "SITE",
      settings: { EMAIL_ADDRESS: "demandes@exemple.fr" },
    });

    await unplugChannel(getAppDatabase(), "EMAIL");
    expect((await load(mailbox)).EMAIL).toMatchObject({ source: "SITE", settings: undefined });
  });

  it("starts afresh for a channel plugged in again, not for new keys", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    expect((await load()).SLACK.answersSince).toBeNull();

    await unplugChannel(getAppDatabase(), "SLACK");
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    expect((await load()).SLACK.answersSince).toEqual(expect.any(Date));
  });

  it("tells that the widget comes from the web interface when the installation has no site", async () => {
    const origin = "https://portail.exemple.fr";
    await addWidgetSite(getAppDatabase(), { projectId: await portalId(), origin });

    expect((await load({ ATTACHMENTS_DIR: "/data" })).WIDGET.source).toBe("SITE");
    expect((await load(installed)).WIDGET.source).toBe("INSTALLATION");
  });
});

describe("needsRestart", () => {
  it("is true for a new account, and for a widget that starts, not for one more site", async () => {
    const before = await load({ ATTACHMENTS_DIR: "/data" });
    expect(needsRestart(before, await load({ ATTACHMENTS_DIR: "/data" }))).toBe(false);

    const projectId = await portalId();
    await addWidgetSite(getAppDatabase(), { projectId, origin: "https://un.exemple.fr" });
    const first = await load({ ATTACHMENTS_DIR: "/data" });
    expect(needsRestart(before, first)).toBe(true);

    await addWidgetSite(getAppDatabase(), { projectId, origin: "https://deux.exemple.fr" });
    await renewWidgetKey(getAppDatabase(), sealer, projectId);
    const second = await load({ ATTACHMENTS_DIR: "/data" });
    expect(needsRestart(first, second)).toBe(false);

    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    const third = await load({ ATTACHMENTS_DIR: "/data" });
    expect(needsRestart(second, third)).toBe(true);
    expect(needsRestart(third, await load({ ATTACHMENTS_DIR: "/data" }))).toBe(false);

    const siteIds = (await listWidgetSites(getAppDatabase())).map(({ id }) => id);
    await removeWidgetSite(getAppDatabase(), siteIds[0] ?? "");
    const fourth = await load({ ATTACHMENTS_DIR: "/data" });
    expect(needsRestart(third, fourth)).toBe(false);
    await removeWidgetSite(getAppDatabase(), siteIds[1] ?? "");
    expect(needsRestart(fourth, await load({ ATTACHMENTS_DIR: "/data" }))).toBe(true);
  });
});
