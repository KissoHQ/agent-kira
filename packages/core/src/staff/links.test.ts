import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { contacts, staffLinks } from "../db/schema.ts";
import { useAppTestDatabase, useTestDatabase } from "../../test/index.ts";
import { saveContactRow } from "../admin/people.ts";
import { saveContact } from "../contacts/save-contact.ts";
import {
  authenticateStaff,
  changeOwnPassword,
  createStaffAccount,
  listStaff,
  saveStaffAccount,
  setStaffDisabled,
  setStaffIdentity,
  setStaffPassword,
  setStaffRole,
} from "./accounts.ts";
import {
  createFirstAdminLink,
  createPasswordLink,
  findStaffLink,
  hasAdministrator,
  inviteStaff,
  listInvitations,
  maxDailyPasswordLinks,
  maxRecentLinks,
  replaceInvitations,
  useStaffLink,
  withdrawInvitation,
  withdrawLink,
} from "./links.ts";
import { findSession, openSession } from "./sessions.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const eve = "eve.admin@team.example";
const dana = "dana.support@team.example";
const password = "a long staff password";
const chosen = { password: "another long password", name: "Eve Admin" };

async function account(email: string, role: "ADMIN" | "MEMBER" = "MEMBER"): Promise<string> {
  const saved = await saveStaffAccount(getAppDatabase(), { email, name: "Dana", password, role });
  if (!saved.ok) {
    throw new Error("The account was not saved");
  }
  return saved.value;
}

async function tokenOf(link: Promise<string | undefined>): Promise<string> {
  const token = await link;
  if (token === undefined) {
    throw new Error("No link was created");
  }
  return token;
}

// In the name of the administrator, created here unless given.
async function invite(email: string, by?: string): Promise<string> {
  const input = { email, name: "Fred", role: "MEMBER" as const };
  const invited = await inviteStaff(getAppDatabase(), input, by ?? (await account(eve, "ADMIN")));
  if (!invited.ok) {
    throw new Error("The person was not invited");
  }
  return invited.value;
}

// Waits until this many queries of the application wait for a lock.
const someoneWaits = (queries = 1) =>
  expect
    .poll(async () => {
      const waiting = await getDatabase().execute(
        sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      return waiting.rowCount;
    })
    .toBe(queries);

// Moves a link back in time, as if it had been sent earlier.
const age = (interval: string) =>
  getDatabase()
    .update(staffLinks)
    .set({
      createdAt: sql`${staffLinks.createdAt} - ${interval}::interval`,
      expiresAt: sql`${staffLinks.expiresAt} - ${interval}::interval`,
    });

describe("the first administrator", () => {
  it("is created with the link, for the email of the installation only", async () => {
    const db = getAppDatabase();
    const token = await tokenOf(createFirstAdminLink(db, eve));

    expect(await findStaffLink(db, token, eve)).toMatchObject({ purpose: "FIRST_ADMIN" });
    // The setting changed since, or is gone.
    expect(await findStaffLink(db, token, dana)).toBeUndefined();
    expect(await useStaffLink(db, token, chosen, dana)).toBeUndefined();
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
    expect(await hasAdministrator(db)).toBe(false);

    expect(await useStaffLink(db, token, chosen, eve)).toMatchObject({ email: eve });
    expect(await hasAdministrator(db)).toBe(true);
    expect(await authenticateStaff(db, eve, chosen.password)).toMatchObject({
      name: "Eve Admin",
      role: "ADMIN",
    });
  });

  it("is created even when they are already a contact", async () => {
    const db = getAppDatabase();
    await getDatabase().insert(contacts).values({ email: eve, name: "eve" });
    const token = await tokenOf(createFirstAdminLink(db, eve));

    expect(await useStaffLink(db, token, chosen, eve)).toBeDefined();
    expect(await listStaff(db)).toMatchObject([{ email: eve, role: "ADMIN" }]);
  });

  it("is only one: with an administrator, no link is created and those sent stop working", async () => {
    const db = getAppDatabase();
    const first = await tokenOf(createFirstAdminLink(db, eve));
    await account(dana, "ADMIN");

    expect(await createFirstAdminLink(db, eve)).toBeUndefined();
    expect(await useStaffLink(db, first, chosen, eve)).toBeUndefined();
    expect(await listStaff(db)).toHaveLength(1);
  });

  it("is created once by two links used at the same time", async () => {
    const db = getAppDatabase();
    const tokens = [
      await tokenOf(createFirstAdminLink(db, eve)),
      await tokenOf(createFirstAdminLink(db, eve)),
    ];

    const used = await Promise.all(tokens.map((token) => useStaffLink(db, token, chosen, eve)));

    expect(used.filter((link) => link !== undefined)).toHaveLength(1);
  });
});

describe("a forgotten password", () => {
  it("is replaced once, and the sessions of the person end", async () => {
    const db = getAppDatabase();
    const contactId = await account(dana);
    const { token: session } = await openSession(db, contactId);
    const token = await tokenOf(createPasswordLink(db, ` ${dana.toUpperCase()} `));
    const other = await tokenOf(createPasswordLink(db, dana));

    expect(await useStaffLink(db, token, chosen)).toMatchObject({ purpose: "NEW_PASSWORD" });

    expect(await authenticateStaff(db, dana, password)).toBeUndefined();
    // The name and the role stay.
    expect(await authenticateStaff(db, dana, chosen.password)).toMatchObject({
      name: "Dana",
      role: "MEMBER",
    });
    expect(await findSession(db, session)).toBeUndefined();
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
    expect(await findStaffLink(db, other)).toBeUndefined();
  });

  it("is replaced once by one link used twice at the same time", async () => {
    const db = getAppDatabase();
    await account(dana);
    const token = await tokenOf(createPasswordLink(db, dana));

    const used = await Promise.all([1, 2].map(() => useStaffLink(db, token, chosen)));

    expect(used.filter((link) => link !== undefined)).toHaveLength(1);
  });

  it("never replaces a password given by an administrator at the same moment", async () => {
    const db = getAppDatabase();
    const contactId = await account(dana);
    const token = await tokenOf(createPasswordLink(db, dana));
    const written = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    // A new password written, and not visible yet to the others.
    const given = getDatabase().transaction(async (tx) => {
      await tx.execute(
        sql`update staff_accounts set password_changed_at = clock_timestamp() where contact_id = ${contactId}`,
      );
      written.resolve();
      await commit.promise;
    });
    await written.promise;

    const used = useStaffLink(db, token, chosen);
    await someoneWaits();
    commit.resolve();
    await given;

    expect(await used).toBeUndefined();
    expect(await authenticateStaff(db, dana, password)).toBeDefined();
  });

  it("gets no link without an enabled account", async () => {
    const db = getAppDatabase();
    await account(eve, "ADMIN");
    const contactId = await account(dana);
    await setStaffDisabled(db, contactId, true);

    expect(await createPasswordLink(db, dana)).toBeUndefined();
    expect(await createPasswordLink(db, "nobody@team.example")).toBeUndefined();
  });

  it.each([
    [
      "the password changed",
      (id: string) => setStaffPassword(getAppDatabase(), id, "x".repeat(15)),
    ],
    ["the account is disabled", (id: string) => setStaffDisabled(getAppDatabase(), id, true)],
    [
      "the email changed",
      (id: string) =>
        setStaffIdentity(getAppDatabase(), id, { email: "dana@new.example", name: "Dana" }),
    ],
  ])("cannot use a link once %s", async (_, change) => {
    const db = getAppDatabase();
    const contactId = await account(dana);
    const token = await tokenOf(createPasswordLink(db, dana));
    await change(contactId);

    expect(await findStaffLink(db, token)).toBeUndefined();
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
  });

  it("cannot use a link again once the account is enabled again, or its email put back", async () => {
    const db = getAppDatabase();
    const contactId = await account(dana);
    const before = await tokenOf(createPasswordLink(db, dana));
    await setStaffDisabled(db, contactId, true);
    await setStaffDisabled(db, contactId, false);
    expect(await findStaffLink(db, before)).toBeUndefined();

    const again = await tokenOf(createPasswordLink(db, dana));
    await setStaffIdentity(db, contactId, { email: "dana@new.example", name: "Dana" });
    await setStaffIdentity(db, contactId, { email: dana, name: "Dana" });
    expect(await findStaffLink(db, again)).toBeUndefined();
  });

  it("gets a new link after a password given by an administrator, whatever was asked before", async () => {
    const db = getAppDatabase();
    const contactId = await account(dana);
    await Promise.all(Array.from({ length: maxRecentLinks }, () => createPasswordLink(db, dana)));
    await setStaffPassword(db, contactId, password);

    expect(await createPasswordLink(db, dana)).toBeDefined();
  });

  it("cannot use a link after an hour", async () => {
    const db = getAppDatabase();
    await account(dana);
    await getDatabase().execute(
      sql`update staff_accounts set password_changed_at = now() - interval '1 day'`,
    );
    const token = await tokenOf(createPasswordLink(db, dana));

    await age("59 minutes");
    expect(await findStaffLink(db, token)).toBeDefined();
    await age("2 minutes");
    expect(await findStaffLink(db, token)).toBeUndefined();
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
  });

  it("does not fill a mailbox, and a link that did not leave does not count", async () => {
    const db = getAppDatabase();
    await account(dana);
    const asked = await Promise.all(
      Array.from({ length: maxRecentLinks + 2 }, () => createPasswordLink(db, dana)),
    );
    const tokens = asked.filter((token) => token !== undefined);

    expect(tokens).toHaveLength(maxRecentLinks);
    // Those already sent still work, whoever asked for them.
    expect(await findStaffLink(db, tokens[0] ?? "")).toBeDefined();
    await withdrawLink(db, tokens[0] ?? "");
    expect(await createPasswordLink(db, dana)).toBeDefined();
  });

  it("leaves the mailbox enough emails for the invitations, whatever strangers ask for", async () => {
    const db = getAppDatabase();
    await account(dana);
    await getDatabase()
      .insert(staffLinks)
      .values(
        Array.from({ length: maxDailyPasswordLinks }, (_, index) => ({
          purpose: "NEW_PASSWORD" as const,
          email: "someone@team.example",
          tokenHash: `hash ${index}`,
          expiresAt: new Date(),
        })),
      );

    expect(await createPasswordLink(db, dana)).toBeUndefined();
    expect(await invite("fred@team.example")).toBeDefined();
    await age("25 hours");
    expect(await createPasswordLink(db, dana)).toBeDefined();
  });

  it("stores only a hash of the link", async () => {
    await account(dana);
    const token = await tokenOf(createPasswordLink(getAppDatabase(), dana));

    expect(JSON.stringify(await getDatabase().select().from(staffLinks))).not.toContain(token);
  });
});

describe("an invitation", () => {
  it("creates the account with the role chosen, once the person accepts", async () => {
    const db = getAppDatabase();
    const token = await invite(dana);
    expect(await listStaff(db)).toHaveLength(1);
    expect(await listInvitations(db)).toMatchObject([{ email: dana, role: "MEMBER" }]);

    expect(await useStaffLink(db, token, { password: chosen.password })).toBeDefined();

    expect(await listStaff(db)).toMatchObject([
      { email: dana, name: "Fred", role: "MEMBER" },
      { email: eve },
    ]);
    expect(await listInvitations(db)).toHaveLength(0);
  });

  it("is replaced by the next one once it was sent, and can be withdrawn", async () => {
    const db = getAppDatabase();
    const by = await account(eve, "ADMIN");
    const first = await invite(dana, by);
    const second = await invite(dana, by);
    expect(await findStaffLink(db, first)).toBeDefined();
    await replaceInvitations(db, dana, second);

    expect(await findStaffLink(db, first)).toBeUndefined();
    const [open] = await listInvitations(db);
    expect(await withdrawInvitation(db, open?.id ?? "")).toBe(dana);
    expect(await useStaffLink(db, second, chosen)).toBeUndefined();
    expect(await withdrawInvitation(db, open?.id ?? "")).toBeUndefined();
  });

  it("leaves the last one when two are sent at the same time", async () => {
    const db = getAppDatabase();
    const by = await account(eve, "ADMIN");
    const first = await invite(dana, by);
    const second = await invite(dana, by);

    await replaceInvitations(db, dana, second);
    await replaceInvitations(db, dana, first);

    expect(await findStaffLink(db, first)).toBeUndefined();
    expect(await findStaffLink(db, second)).toBeDefined();
  });

  it.each([
    [
      "disabled",
      async (id: string) => {
        await setStaffDisabled(getAppDatabase(), id, true);
        await setStaffDisabled(getAppDatabase(), id, false);
      },
    ],
    [
      "made a member",
      async (id: string) => {
        await setStaffRole(getAppDatabase(), id, "MEMBER");
        await setStaffRole(getAppDatabase(), id, "ADMIN");
      },
    ],
    [
      "made a member by the command",
      async (id: string) => {
        await account(eve, "MEMBER");
        await setStaffRole(getAppDatabase(), id, "ADMIN");
      },
    ],
  ])("does not work again once its author was %s, then put back", async (_, leaveAndReturn) => {
    await account("other.admin@team.example", "ADMIN");
    const by = await account(eve, "ADMIN");
    const token = await invite(dana, by);

    await leaveAndReturn(by);

    expect(await findStaffLink(getAppDatabase(), token)).toBeUndefined();
  });

  it.each([
    [
      "an administrator gave them another",
      (id: string) => setStaffPassword(getAppDatabase(), id, chosen.password),
    ],
    [
      "they changed it",
      (contactId: string) =>
        changeOwnPassword(
          getAppDatabase(),
          { contactId, email: eve },
          password,
          chosen.password,
          "no session",
        ),
    ],
    [
      "they forgot it",
      async () => {
        const token = await tokenOf(createPasswordLink(getAppDatabase(), eve));
        return useStaffLink(getAppDatabase(), token, chosen);
      },
    ],
  ])(
    "ends with the password of its author, which someone else may have known: %s",
    async (_, change) => {
      const by = await account(eve, "ADMIN");
      const token = await invite(dana, by);

      await change(by);

      expect(await authenticateStaff(getAppDatabase(), eve, chosen.password)).toBeDefined();
      expect(await findStaffLink(getAppDatabase(), token)).toBeUndefined();
    },
  );

  const elsewhere = { email: "dana@new.example", name: "Dana" };
  it.each([
    [
      "an account created without email",
      async () => {
        const input = { email: dana, name: "Dana", password };
        const created = await createStaffAccount(getAppDatabase(), input);
        await setStaffIdentity(getAppDatabase(), created.ok ? created.value : "", elsewhere);
      },
    ],
    [
      "an account created by the command",
      async () => {
        await setStaffIdentity(getAppDatabase(), await account(dana), elsewhere);
      },
    ],
    [
      "a member whose email changed",
      async () => {
        const id = await account("dana@old.example");
        await setStaffIdentity(getAppDatabase(), id, { email: dana, name: "Dana" });
        await setStaffIdentity(getAppDatabase(), id, elsewhere);
      },
    ],
    [
      "a contact of a client",
      async () => {
        const saved = await saveContactRow(getAppDatabase(), { email: dana, projectIds: [] });
        const id = saved.ok ? saved.value : "";
        await saveContactRow(getAppDatabase(), { ...elsewhere, projectIds: [] }, id);
      },
    ],
    [
      "a contact added by the command",
      async () => {
        const input = { email: dana, name: "Dana", projects: [] };
        const id = await saveContact(getAppDatabase(), input);
        await saveContactRow(getAppDatabase(), { ...elsewhere, projectIds: [] }, id);
      },
    ],
  ])("does not work again once its email was the one of %s", async (_, takeAndLeave) => {
    const token = await invite(dana);

    await takeAndLeave();

    const taken = await getDatabase().select().from(contacts).where(eq(contacts.email, dana));
    expect(taken).toHaveLength(0);
    expect(await findStaffLink(getAppDatabase(), token)).toBeUndefined();
  });

  it("ends with the administrator who sent it", async () => {
    const db = getAppDatabase();
    await account("other.admin@team.example", "ADMIN");
    const by = await account(eve, "ADMIN");
    const token = await invite(dana, by);
    await setStaffDisabled(db, by, true);

    expect(await listInvitations(db)).toHaveLength(0);
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
  });

  it("is either withdrawn or used, never both", async () => {
    const db = getAppDatabase();
    const token = await invite(dana);
    const [open] = await listInvitations(db);

    // The person is using it: their contact, held by another transaction, keeps them waiting after the
    // link was read.
    const written = Promise.withResolvers<void>();
    const cancel = Promise.withResolvers<void>();
    const held = getDatabase()
      .transaction(async (tx) => {
        await tx.insert(contacts).values({ email: dana, name: "Dana" });
        written.resolve();
        await cancel.promise;
      })
      .catch(() => undefined);
    await written.promise;
    const using = useStaffLink(db, token, chosen);
    await someoneWaits();
    const withdrawing = withdrawInvitation(db, open?.id ?? "");
    await Promise.race([withdrawing, someoneWaits(2)]);
    cancel.reject(new Error("Cancelled"));
    await held;

    expect(await using).toBeDefined();
    expect(await withdrawing).toBeUndefined();
  });

  it("lasts 24 hours", async () => {
    const token = await invite(dana);

    await age("23 hours 59 minutes");
    expect(await findStaffLink(getAppDatabase(), token)).toBeDefined();
    await age("2 minutes");
    expect(await findStaffLink(getAppDatabase(), token)).toBeUndefined();
  });

  it("never takes over a member or a contact of a client, even one added since", async () => {
    const db = getAppDatabase();
    const by = await account(eve, "ADMIN");
    const input = { name: "Fred", role: "ADMIN" as const };
    expect(await inviteStaff(db, { ...input, email: eve }, by)).toEqual({
      ok: false,
      error: "IDENTITY_TAKEN",
    });

    const token = await invite(dana, by);
    // Writing to the agent does not end an invitation; being added as a contact of a client does.
    await getDatabase()
      .insert(contacts)
      .values({ email: dana, name: "Dana", selfRegistered: true });
    expect(await listInvitations(db)).toHaveLength(1);
    await getDatabase()
      .update(contacts)
      .set({ selfRegistered: false })
      .where(eq(contacts.email, dana));
    expect(await listInvitations(db)).toHaveLength(0);
    expect(await useStaffLink(db, token, chosen)).toBeUndefined();
    expect(await inviteStaff(db, { ...input, email: dana }, by)).toEqual({
      ok: false,
      error: "CLIENT_CONTACT",
    });
    const [contact] = await getDatabase().select().from(contacts).where(eq(contacts.email, dana));
    expect(contact?.name).toBe("Dana");
  });
});
