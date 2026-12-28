import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { channelSettings } from "../db/schema.ts";
import {
  emailAccountInput,
  listSavedChannels,
  openChannelAccounts,
  renewMailboxPassword,
  saveChannelAccount,
  slackKeysInput,
  unplugChannel,
} from "./channels.ts";
import { createSealer } from "./seal.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const sealer = createSealer("s".repeat(32));
const slack = { options: {}, keys: { botToken: "xoxb-1", appToken: "xapp-1" } };
const email = emailAccountInput.parse({
  provider: "GMAIL",
  address: " Demandes@Exemple.fr ",
  password: "abcd efgh ijkl mnop",
});

const saveMailbox = async (options: Partial<typeof email.options>) => {
  const account = { ...email, options: { ...email.options, ...options } };
  await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", account);
  const { EMAIL } = await openChannelAccounts(getServerDatabase(), sealer);
  return EMAIL?.kind === "ACCOUNT" ? EMAIL.answersSince : undefined;
};

describe("the accounts of the channels", () => {
  it("are saved by the web interface and opened by the server", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", email);

    expect(await openChannelAccounts(getServerDatabase(), sealer)).toEqual({
      SLACK: {
        kind: "ACCOUNT",
        updatedAt: expect.any(Date),
        answersSince: null,
        account: slack,
      },
      EMAIL: {
        kind: "ACCOUNT",
        updatedAt: expect.any(Date),
        answersSince: null,
        account: {
          options: {
            provider: "GMAIL",
            address: "demandes@exemple.fr",
            imapHost: "imap.gmail.com",
            smtpHost: "smtp.gmail.com",
          },
          keys: { password: "abcdefghijklmnop" },
        },
      },
    });
  });

  it("are listed without their keys, which are not written in clear", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", email);

    const saved = await listSavedChannels(getAppDatabase());
    const stored = await getDatabase().select().from(channelSettings);

    expect(saved).toEqual([
      { channel: "EMAIL", updatedAt: expect.any(Date), email: email.options },
    ]);
    expect(JSON.stringify(stored)).not.toContain("abcdefghijklmnop");
  });

  it("are replaced, then erased when the channel is unplugged", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    const keys = { botToken: "xoxb-2", appToken: "xapp-2" };
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", { options: {}, keys });
    expect((await openChannelAccounts(getServerDatabase(), sealer)).SLACK).toMatchObject({
      account: { keys },
    });

    await unplugChannel(getAppDatabase(), "SLACK");

    expect((await openChannelAccounts(getServerDatabase(), sealer)).SLACK?.kind).toBe("UNPLUGGED");
    const [row] = await getDatabase().select().from(channelSettings);
    expect(row?.sealedKeys).toBeNull();
  });

  it("leave to the team what came while the channel was unplugged, not while its key was refused", async () => {
    const since = async (channel: "SLACK" | "EMAIL") => {
      const saved = (await openChannelAccounts(getServerDatabase(), sealer))[channel];
      return saved?.kind === "ACCOUNT" ? saved.answersSince : undefined;
    };
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    expect(await since("SLACK")).toBeNull();

    const unpluggedAt = new Date();
    await unplugChannel(getAppDatabase(), "SLACK");
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    const pluggedAgain = await since("SLACK");
    expect(pluggedAgain?.getTime()).toBeGreaterThanOrEqual(unpluggedAt.getTime());
    // New keys later change nothing to it.
    await saveChannelAccount(getAppDatabase(), sealer, "SLACK", slack);
    expect(await since("SLACK")).toEqual(pluggedAgain);

    // Instead of another mailbox, given by the installation.
    const another = { isAnotherAccount: true };
    await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", email, another);
    expect(await since("EMAIL")).toBeInstanceOf(Date);
  });

  it("goes on in the same mailbox given again, and starts afresh in another one", async () => {
    expect(await saveMailbox({})).toBeNull();
    expect(await saveMailbox({ smtpHost: "smtp2.exemple.fr" })).toBeNull();
    const other = await saveMailbox({ address: "autre@exemple.fr" });
    expect(other).toBeInstanceOf(Date);
    expect(await saveMailbox({ address: "autre@exemple.fr" })).toEqual(other);
    expect(
      await saveMailbox({ address: "autre@exemple.fr", imapHost: "imap2.exemple.fr" }),
    ).not.toEqual(other);
  });

  it("take a new password only for the mailbox that is still plugged in", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", email, { isAnotherAccount: true });
    const [saved] = await listSavedChannels(getAppDatabase());
    const savedAt = saved?.updatedAt ?? new Date(0);
    const renewed = { ...email, keys: { password: "renewed" } };

    expect(await renewMailboxPassword(getAppDatabase(), sealer, renewed, new Date(0))).toBe(false);
    expect(await renewMailboxPassword(getAppDatabase(), sealer, renewed, savedAt)).toBe(true);
    expect((await openChannelAccounts(getServerDatabase(), sealer)).EMAIL).toMatchObject({
      answersSince: savedAt,
      account: { keys: { password: "renewed" } },
    });

    await unplugChannel(getAppDatabase(), "EMAIL");
    const [unplugged] = await listSavedChannels(getAppDatabase());
    expect(
      await renewMailboxPassword(
        getAppDatabase(),
        sealer,
        renewed,
        unplugged?.updatedAt ?? new Date(0),
      ),
    ).toBe(false);
  });

  it("cannot be read without the secret, nor sent to another mail server", async () => {
    await saveChannelAccount(getAppDatabase(), sealer, "EMAIL", email);
    const kind = async (given: typeof sealer | undefined) =>
      (await openChannelAccounts(getServerDatabase(), given)).EMAIL?.kind;

    expect(await kind(undefined)).toBe("UNREADABLE");
    expect(await kind(createSealer("t".repeat(32)))).toBe("UNREADABLE");

    await getAppDatabase()
      .update(channelSettings)
      .set({ options: { ...email.options, imapHost: "imap.evil.example" } })
      .where(eq(channelSettings.channel, "EMAIL"));
    expect(await kind(sealer)).toBe("UNREADABLE");
  });
});

const parse = (imapHost: string) =>
  emailAccountInput.safeParse({
    provider: "OTHER",
    address: "demandes@exemple.fr",
    imapHost,
    smtpHost: "smtp.exemple.fr",
    password: "secret with spaces",
  });

describe("what an administrator types", () => {
  it("refuses the keys of Slack in the wrong place", () => {
    expect(slackKeysInput.safeParse({ botToken: "xoxb-1", appToken: "xapp-1" }).success).toBe(true);
    expect(slackKeysInput.safeParse({ botToken: "xapp-1", appToken: "xoxb-1" }).success).toBe(
      false,
    );
    expect(slackKeysInput.safeParse({ botToken: "xoxb-1 2", appToken: "xapp-1" }).success).toBe(
      false,
    );
  });

  it("takes the name of a mail server alone", () => {
    expect(parse("Imap.Exemple.fr").data).toEqual({
      options: {
        provider: "OTHER",
        address: "demandes@exemple.fr",
        imapHost: "imap.exemple.fr",
        smtpHost: "smtp.exemple.fr",
      },
      keys: { password: "secret with spaces" },
    });
    for (const wrong of [
      "postgres",
      "127.0.0.1",
      "imap.exemple.fr:993",
      "https://exemple.fr",
      "",
    ]) {
      expect(parse(wrong).success).toBe(false);
    }
  });
});
