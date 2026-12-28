import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, Transaction } from "../db/client.ts";
import { isUniqueViolation } from "../db/errors.ts";
import { contacts, staffAccounts, staffLinks, staffRole } from "../db/schema.ts";
import { fail, type Result, succeed } from "../requests/views.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { closeSessionsOf } from "./sessions.ts";

// NIST SP 800-63B asks for at least 15 characters when the password is the only factor. The
// maximum keeps a sign-in attempt from costing too much.
export const minPasswordLength = 15;
export const maxPasswordLength = 128;

export type StaffRole = (typeof staffRole.enumValues)[number];

const password = z.string().min(minPasswordLength).max(maxPasswordLength);

export const staffAccountInput = z.object({
  email: z.email().max(254).toLowerCase(),
  name: z.string().trim().min(1).max(120),
  password,
  // Kept as it is for an existing account when not given.
  role: z.enum(staffRole.enumValues).optional(),
});

export type StaffAccountInput = z.infer<typeof staffAccountInput>;

export const passwordInput = password;

export interface StaffMember {
  contactId: string;
  name: string | null;
  email: string | null;
  role: StaffRole;
}

// What a new password changes on an account.
const withPassword = (passwordHash: string) => ({ passwordHash, passwordChangedAt: sql`now()` });

// Hash compared when the email is unknown, so an answer takes as long for an unknown email as for
// a wrong password and does not tell which addresses have an account.
let unknownAccountHash: Promise<string> | undefined;

// Creates the account of a team member, a member unless told otherwise, or sets a new password.
// The contact is found by email, or created. A new password ends every open session; a disabled
// account stays disabled, as only an administrator enables it again. The last administrator stays one.
export async function saveStaffAccount(
  db: Database,
  input: StaffAccountInput,
): Promise<Result<string, "LAST_ADMIN">> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    if (input.role === "MEMBER") {
      const administrators = await lockedAdministrators(tx);
      const [existing] = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(eq(contacts.email, input.email));
      if (existing !== undefined && isLastAdministrator(administrators, existing.id)) {
        return fail("LAST_ADMIN");
      }
    }
    return succeed(await storeAccount(tx, { ...input, passwordHash }));
  });
}

// Ends the links that would still change the password of the account: one asked for before it was
// disabled, or before its password or email changed, may be in the hands of someone else.
async function endPasswordLinks(tx: Transaction, contactId: string): Promise<void> {
  const email = tx
    .select({ email: contacts.email })
    .from(contacts)
    .where(eq(contacts.id, contactId));
  await tx
    .update(staffLinks)
    .set({ closedAt: sql`now()` })
    .where(
      and(
        eq(staffLinks.purpose, "NEW_PASSWORD"),
        inArray(staffLinks.email, email),
        isNull(staffLinks.closedAt),
      ),
    );
}

// Ends the invitations sent by someone who no longer manages the team, so they do not work again if
// this person comes back.
async function endInvitationsBy(tx: Transaction, contactId: string): Promise<void> {
  await tx
    .update(staffLinks)
    .set({ closedAt: sql`now()` })
    .where(and(eq(staffLinks.invitedBy, contactId), isNull(staffLinks.closedAt)));
}

type StoredAccount = Omit<StaffAccountInput, "password"> & { passwordHash: string };

// Writes the account of this email, whether the contact or the account exists or not.
export async function storeAccount(tx: Transaction, account: StoredAccount): Promise<string> {
  const { email, name, role, passwordHash } = account;
  const [contact] = await tx
    .insert(contacts)
    .values({ email, name })
    .onConflictDoUpdate({ target: contacts.email, set: { name: sql`excluded.name` } })
    .returning({ id: contacts.id });
  if (contact === undefined) {
    throw new Error("The contact of the account was not stored");
  }
  await tx
    .insert(staffAccounts)
    .values({ contactId: contact.id, passwordHash, role: role ?? "MEMBER" })
    .onConflictDoUpdate({
      target: staffAccounts.contactId,
      set: { ...withPassword(passwordHash), ...(role === undefined ? {} : { role }) },
    });
  await closeSessionsOf(tx, contact.id);
  await endPasswordLinks(tx, contact.id);
  return contact.id;
}

type NewAccountRefusal = "IDENTITY_TAKEN" | "CLIENT_CONTACT";

// Why an email cannot be the one of a new account: it is already a member, or a contact of a client.
export async function newAccountRefusal(
  db: Database | Transaction,
  email: string,
): Promise<NewAccountRefusal | undefined> {
  const [existing] = await db
    .select({ staff: staffAccounts.contactId })
    .from(contacts)
    .leftJoin(staffAccounts, eq(staffAccounts.contactId, contacts.id))
    .where(eq(contacts.email, email));
  if (existing === undefined) {
    return undefined;
  }
  return existing.staff === null ? "CLIENT_CONTACT" : "IDENTITY_TAKEN";
}

// Creates the account of a new team member from the web interface. Nothing existing is changed: an
// email that is already a member, or already a contact of a client, is refused, so an account can
// neither overwrite another one nor turn a person of a client into a member who sees every request.
export async function createStaffAccount(
  db: Database,
  input: StaffAccountInput,
): Promise<Result<string, NewAccountRefusal>> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction((tx) => addAccount(tx, { ...input, passwordHash }));
}

export async function addAccount(
  tx: Transaction,
  account: StoredAccount,
): Promise<Result<string, NewAccountRefusal>> {
  const { email, name, role, passwordHash } = account;
  const [contact] = await tx
    .insert(contacts)
    .values({ email, name })
    .onConflictDoNothing({ target: contacts.email })
    .returning({ id: contacts.id });
  if (contact === undefined) {
    return fail((await newAccountRefusal(tx, email)) ?? "IDENTITY_TAKEN");
  }
  await tx
    .insert(staffAccounts)
    .values({ contactId: contact.id, passwordHash, role: role ?? "MEMBER" });
  return succeed(contact.id);
}

export const staffIdentityInput = z.object({
  email: z.email().max(254).toLowerCase(),
  name: z.string().trim().min(1).max(120),
});

// Changes the name and the sign-in email of a team member. A new email ends their sessions, so a
// session opened under the old email does not go on.
export async function setStaffIdentity(
  db: Database,
  contactId: string,
  input: z.infer<typeof staffIdentityInput>,
): Promise<Result<null, "NOT_FOUND" | "IDENTITY_TAKEN">> {
  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ email: contacts.email })
        .from(staffAccounts)
        .innerJoin(contacts, eq(contacts.id, staffAccounts.contactId))
        .where(eq(staffAccounts.contactId, contactId))
        .for("update");
      if (current === undefined) {
        return fail("NOT_FOUND");
      }
      if (current.email !== input.email) {
        await endPasswordLinks(tx, contactId);
      }
      await tx
        .update(contacts)
        .set({ email: input.email, name: input.name })
        .where(eq(contacts.id, contactId));
      if (current.email !== input.email) {
        await closeSessionsOf(tx, contactId);
      }
      return succeed(null);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return fail("IDENTITY_TAKEN");
    }
    throw error;
  }
}

// The team member with this email and password, if their account is enabled.
export async function authenticateStaff(
  db: Database,
  email: string,
  given: string,
): Promise<StaffMember | undefined> {
  const [account] = await db
    .select({
      contactId: contacts.id,
      name: contacts.name,
      email: contacts.email,
      role: staffAccounts.role,
      passwordHash: staffAccounts.passwordHash,
    })
    .from(staffAccounts)
    .innerJoin(contacts, eq(contacts.id, staffAccounts.contactId))
    .where(and(eq(contacts.email, email.trim().toLowerCase()), isNull(staffAccounts.disabledAt)));
  if (account === undefined || given.length > maxPasswordLength) {
    unknownAccountHash ??= hashPassword("unknown account");
    await verifyPassword(given.slice(0, maxPasswordLength), await unknownAccountHash);
    return undefined;
  }
  if (!(await verifyPassword(given, account.passwordHash))) {
    return undefined;
  }
  return {
    contactId: account.contactId,
    name: account.name,
    email: account.email,
    role: account.role,
  };
}

export interface StaffRow {
  contactId: string;
  email: string | null;
  name: string | null;
  role: StaffRole;
  disabled: boolean;
}

export async function listStaff(db: Database): Promise<StaffRow[]> {
  const rows = await db
    .select({
      contactId: staffAccounts.contactId,
      email: contacts.email,
      name: contacts.name,
      role: staffAccounts.role,
      disabledAt: staffAccounts.disabledAt,
    })
    .from(staffAccounts)
    .innerJoin(contacts, eq(contacts.id, staffAccounts.contactId))
    .orderBy(asc(contacts.email));
  return rows.map((row) => ({
    contactId: row.contactId,
    email: row.email,
    name: row.name,
    role: row.role,
    disabled: row.disabledAt !== null,
  }));
}

// Locks the enabled administrators, so two of them cannot remove each other at the same time and
// leave nobody to manage the accounts.
async function lockedAdministrators(tx: Transaction): Promise<string[]> {
  const rows = await tx
    .select({ contactId: staffAccounts.contactId })
    .from(staffAccounts)
    .where(and(eq(staffAccounts.role, "ADMIN"), isNull(staffAccounts.disabledAt)))
    .for("update");
  return rows.map((row) => row.contactId);
}

const isLastAdministrator = (administrators: string[], contactId: string) =>
  administrators.length === 1 && administrators[0] === contactId;

export async function setStaffRole(
  db: Database,
  contactId: string,
  role: StaffRole,
): Promise<Result<null, "NOT_FOUND" | "LAST_ADMIN">> {
  return db.transaction(async (tx) => {
    if (role !== "ADMIN" && isLastAdministrator(await lockedAdministrators(tx), contactId)) {
      return fail("LAST_ADMIN");
    }
    const [row] = await tx
      .update(staffAccounts)
      .set({ role })
      .where(eq(staffAccounts.contactId, contactId))
      .returning({ contactId: staffAccounts.contactId });
    if (row === undefined) {
      return fail("NOT_FOUND");
    }
    if (role !== "ADMIN") {
      await endInvitationsBy(tx, contactId);
    }
    return succeed(null);
  });
}

// A disabled account can no longer sign in, and its open sessions end at once.
export async function setStaffDisabled(
  db: Database,
  contactId: string,
  disabled: boolean,
): Promise<Result<null, "NOT_FOUND" | "LAST_ADMIN">> {
  return db.transaction(async (tx) => {
    if (disabled && isLastAdministrator(await lockedAdministrators(tx), contactId)) {
      return fail("LAST_ADMIN");
    }
    const [row] = await tx
      .update(staffAccounts)
      .set({ disabledAt: disabled ? new Date() : null })
      .where(eq(staffAccounts.contactId, contactId))
      .returning({ contactId: staffAccounts.contactId });
    if (row === undefined) {
      return fail("NOT_FOUND");
    }
    if (disabled) {
      await closeSessionsOf(tx, contactId);
      await endPasswordLinks(tx, contactId);
      await endInvitationsBy(tx, contactId);
    }
    return succeed(null);
  });
}

// A new password given by an administrator: every session of the person ends.
export async function setStaffPassword(
  db: Database,
  contactId: string,
  newPassword: string,
): Promise<Result<null, "NOT_FOUND">> {
  const passwordHash = await hashPassword(newPassword);
  return db.transaction(async (tx) =>
    (await storePassword(tx, contactId, passwordHash)) ? succeed(null) : fail("NOT_FOUND"),
  );
}

// Whether the account exists. Its sessions end.
export async function storePassword(
  tx: Transaction,
  contactId: string,
  passwordHash: string,
): Promise<boolean> {
  const [row] = await tx
    .update(staffAccounts)
    .set(withPassword(passwordHash))
    .where(eq(staffAccounts.contactId, contactId))
    .returning({ contactId: staffAccounts.contactId });
  await closeSessionsOf(tx, contactId);
  await endPasswordLinks(tx, contactId);
  return row !== undefined;
}

// A team member changes their own password, giving the current one: their other sessions end, and
// the one they use stays open.
export async function changeOwnPassword(
  db: Database,
  member: { contactId: string; email: string | null },
  current: string,
  next: string,
  sessionToken: string,
): Promise<Result<null, "WRONG_PASSWORD">> {
  const checked =
    member.email === null ? undefined : await authenticateStaff(db, member.email, current);
  if (checked?.contactId !== member.contactId) {
    return fail("WRONG_PASSWORD");
  }
  const passwordHash = await hashPassword(next);
  await db.transaction(async (tx) => {
    await tx
      .update(staffAccounts)
      .set(withPassword(passwordHash))
      .where(eq(staffAccounts.contactId, member.contactId));
    await closeSessionsOf(tx, member.contactId, sessionToken);
    await endPasswordLinks(tx, member.contactId);
  });
  return succeed(null);
}
