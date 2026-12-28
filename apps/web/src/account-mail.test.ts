import { createSealer, forgetAccountMailbox, saveAccountMailbox } from "@request-agent/core";
import { useAppTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type AccountMailOptions, createAccountMail } from "./account-mail.ts";
import type { Mailer, MailerSettings } from "./mailer.ts";

useTestDatabase();
const getDatabase = useAppTestDatabase();

const sealer = createSealer("s".repeat(32));
const origin = "https://kira.example";
const mailbox = { address: "comptes@exemple.fr", smtpHost: "smtp.exemple.fr", password: "secret" };
const onError = vi.fn<(error: unknown) => void>();
const createMailer = vi.fn<(settings: MailerSettings) => Mailer>();

const refused = () => Promise.reject(new Error("Invalid login"));

const choose = (options: Partial<AccountMailOptions> = {}) =>
  createAccountMail({
    db: getDatabase(),
    sealer,
    installed: { origin, address: "installation@exemple.fr", send: () => Promise.resolve() },
    origin,
    createMailer,
    onError,
    ...options,
  });

beforeEach(() => {
  onError.mockReset();
  createMailer.mockReset();
  createMailer.mockReturnValue({ send: () => Promise.resolve(), check: () => Promise.resolve() });
});

describe("the mailbox that sends the links", () => {
  it("is the one of the installation until an administrator gives another", async () => {
    const choice = choose();
    expect(await choice.current()).toMatchObject({
      address: "installation@exemple.fr",
      source: "INSTALLATION",
    });

    await saveAccountMailbox(getDatabase(), sealer, mailbox);
    choice.changed();

    expect(await choice.current()).toMatchObject({ address: mailbox.address, source: "SITE" });
    expect(createMailer).toHaveBeenCalledExactlyOnceWith({
      host: "smtp.exemple.fr",
      port: 587,
      user: mailbox.address,
      password: "secret",
      from: mailbox.address,
      allowClear: false,
    });

    await forgetAccountMailbox(getDatabase());
    choice.changed();

    expect(await choice.current()).toMatchObject({ source: "INSTALLATION" });
  });

  it("can be given without one of the installation", async () => {
    const choice = choose({ installed: undefined });
    expect(await choice.current()).toBeUndefined();

    await saveAccountMailbox(getDatabase(), sealer, mailbox);
    choice.changed();

    expect(await choice.current()).toMatchObject({ address: mailbox.address, origin });
  });

  it("is the one of the installation when the saved one cannot be read", async () => {
    await saveAccountMailbox(getDatabase(), sealer, mailbox);
    const choice = choose({ sealer: createSealer("t".repeat(32)) });

    expect(await choice.current()).toMatchObject({ source: "INSTALLATION" });
    expect(choice.isUnreadable()).toBe(true);
  });

  it("is looked for again when the database did not answer", async () => {
    await saveAccountMailbox(getDatabase(), sealer, mailbox);
    let isDown = true;
    const db = new Proxy(getDatabase(), {
      get: (target, name, receiver) => {
        if (name === "select" && isDown) {
          throw new Error("Database down");
        }
        return Reflect.get(target, name, receiver);
      },
    });
    const choice = choose({ db });
    expect(await choice.current()).toMatchObject({ source: "INSTALLATION" });
    expect(onError).toHaveBeenCalledOnce();

    isDown = false;

    expect(await choice.current()).toMatchObject({ source: "SITE" });
    // Kept in memory from then on, with what is known of its failures.
    expect(await choice.current()).toBe(await choice.current());
    expect(createMailer).toHaveBeenCalledOnce();
  });

  it("tells its own failures, and not those of the one before", async () => {
    const choice = choose({ installed: { origin, send: refused, check: refused } });
    await (await choice.current())?.answers();
    expect(choice.failingSince()).toBeDefined();

    await saveAccountMailbox(getDatabase(), sealer, mailbox);
    choice.changed();
    await choice.current();

    expect(choice.failingSince()).toBeUndefined();
  });
});
