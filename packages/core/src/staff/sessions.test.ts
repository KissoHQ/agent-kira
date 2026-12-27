import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { staffAccount } from "../../test/staff-account.ts";
import { staffAccounts, staffSessions } from "../db/schema.ts";
import { saveStaffAccount, setStaffDisabled, setStaffPassword } from "./accounts.ts";
import {
  closeSession,
  deviceLifetimeMs,
  deviceOf,
  findSession,
  isKnownDevice,
  openSession,
  sessionDurationMs,
  sessionIdleMs,
} from "./sessions.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

let contactId: string;

beforeEach(async () => {
  contactId = await staffAccount(getAppDatabase(), {
    email: "dana.support@team.example",
    name: "Dana Support",
    password: "a long staff password",
  });
});

describe("openSession", () => {
  it("returns a random token and stores only its hash", async () => {
    const first = await openSession(getAppDatabase(), contactId);
    const second = await openSession(getAppDatabase(), contactId);

    const stored = await getDatabase()
      .select({ hash: staffSessions.tokenHash })
      .from(staffSessions);
    expect(first.token).toMatch(/^[\w-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(stored.map((row) => row.hash)).not.toContain(first.token);
    expect(stored).toHaveLength(2);
  });
});

describe("isKnownDevice", () => {
  const email = "dana.support@team.example";

  it("knows the browser of a past sign-in, even once the session ended", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);
    await closeSession(getAppDatabase(), token);

    expect(
      await isKnownDevice(getAppDatabase(), " Dana.Support@team.example ", deviceOf(token)),
    ).toBe(true);
  });

  it("does not know it for another account, nor a value that is not one of a browser", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);
    await saveStaffAccount(getAppDatabase(), {
      email: "eli@team.example",
      name: "Eli",
      password: "another staff password",
    });

    expect(await isKnownDevice(getAppDatabase(), "eli@team.example", deviceOf(token))).toBe(false);
    expect(await isKnownDevice(getAppDatabase(), email, deviceOf("invented"))).toBe(false);
    expect(await isKnownDevice(getAppDatabase(), email, token)).toBe(false);
  });

  it("forgets it when the password changes, or when the account is disabled", async () => {
    const isKnown = async (token: string) =>
      isKnownDevice(getAppDatabase(), email, deviceOf(token));
    const old = await openSession(getAppDatabase(), contactId);
    await setStaffPassword(getAppDatabase(), contactId, "another staff password");
    const recent = await openSession(getAppDatabase(), contactId);

    expect(await isKnown(old.token)).toBe(false);
    expect(await isKnown(recent.token)).toBe(true);
    await setStaffDisabled(getAppDatabase(), contactId, true);
    expect(await isKnown(recent.token)).toBe(false);
  });

  it("forgets it a month after its last sign-in", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);
    const minute = 60 * 1000;
    const known = (now: Date) => isKnownDevice(getAppDatabase(), email, deviceOf(token), now);
    expect(await known(new Date(Date.now() + deviceLifetimeMs - minute))).toBe(true);
    expect(await known(new Date(Date.now() + deviceLifetimeMs + minute))).toBe(false);
  });

  it("does not open a session", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);

    expect(await findSession(getAppDatabase(), deviceOf(token))).toBeUndefined();
  });
});

describe("findSession", () => {
  it("finds the team member of an open session", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);

    await expect(findSession(getAppDatabase(), token)).resolves.toEqual({
      contactId,
      name: "Dana Support",
      email: "dana.support@team.example",
      role: "MEMBER",
    });
    await expect(findSession(getAppDatabase(), `${token}x`)).resolves.toBe(undefined);
  });

  it("ends the session after its duration, even when it is used all along", async () => {
    const opened = new Date("2026-10-29T08:00:00Z");
    const { token } = await openSession(getAppDatabase(), contactId, opened);
    const at = (ms: number) => new Date(opened.getTime() + ms);

    // Used every half hour of the working day, one request after the other.
    for (let elapsed = 30 * 60 * 1000; elapsed < sessionDurationMs; elapsed += 30 * 60 * 1000) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(findSession(getAppDatabase(), token, at(elapsed))).resolves.toBeDefined();
    }
    await expect(
      findSession(getAppDatabase(), token, at(sessionDurationMs - 1)),
    ).resolves.toBeDefined();
    await expect(findSession(getAppDatabase(), token, at(sessionDurationMs))).resolves.toBe(
      undefined,
    );
  });

  it("ends a session left without use for too long", async () => {
    const opened = new Date("2026-10-29T08:00:00Z");
    const { token } = await openSession(getAppDatabase(), contactId, opened);

    await expect(
      findSession(getAppDatabase(), token, new Date(opened.getTime() + sessionIdleMs - 1)),
    ).resolves.toBeDefined();
    await expect(
      findSession(getAppDatabase(), token, new Date(opened.getTime() + 2 * sessionIdleMs)),
    ).resolves.toBeUndefined();
  });

  it("ends the sessions of a disabled account", async () => {
    const { token } = await openSession(getAppDatabase(), contactId);

    await getDatabase().update(staffAccounts).set({ disabledAt: new Date() });

    await expect(findSession(getAppDatabase(), token)).resolves.toBe(undefined);
  });
});

describe("closeSession", () => {
  it("ends only the session that signs out", async () => {
    const signedOut = await openSession(getAppDatabase(), contactId);
    const other = await openSession(getAppDatabase(), contactId);

    await closeSession(getAppDatabase(), signedOut.token);

    await expect(findSession(getAppDatabase(), signedOut.token)).resolves.toBe(undefined);
    await expect(findSession(getAppDatabase(), other.token)).resolves.toBeDefined();
  });
});
