import { and, asc, count, eq, gt, inArray, isNull, lt, not, notExists, sql } from "drizzle-orm";
import { z } from "zod";

import { isUnmanaged } from "../contacts/unmanaged.ts";
import type { Database, Transaction } from "../db/client.ts";
import { contacts, staffAccounts, staffLinkPurpose, staffLinks, staffRole } from "../db/schema.ts";
import { fail, type Result, succeed } from "../requests/views.ts";
import {
  addAccount,
  newAccountRefusal,
  type StaffRole,
  storeAccount,
  storePassword,
} from "./accounts.ts";
import { lockLinks } from "./end-links.ts";
import { hashPassword } from "./password.ts";
import { createToken, hashToken } from "./sessions.ts";

// The links sent by email with which a person chooses the password of their account: the first
// administrator, a person invited to the team, or someone who forgot their password. They follow the
// OWASP Forgot Password Cheat Sheet: random, stored as a hash, for one use and a short time.

// For a link the person just asked for and waits for.
const linkDurationMs = 60 * 60 * 1000;
// For an invitation, which the person does not expect: the longest NIST SP 800-63B-4 allows for a code
// sent to an email address.
const invitationDurationMs = 24 * 60 * 60 * 1000;
// How long the daily purge keeps a link that ended.
export const endedLinkRetentionMs = 24 * 60 * 60 * 1000;
// Links still open for one email, so nobody can fill the mailbox of a person. They all work until one
// is used: a stranger who asks for some does not stop the person from using the last one.
export const maxRecentLinks = 3;
// Links for a forgotten password sent in a day to the whole team. Anyone can ask for them, each one used
// sends a second email, and a mailbox sends a limited number of emails a day, 500 for Gmail: the rest is
// kept for the invitations.
export const maxDailyPasswordLinks = 200;

type Purpose = (typeof staffLinkPurpose.enumValues)[number];

const isOpen = () => and(isNull(staffLinks.closedAt), gt(staffLinks.expiresAt, sql`now()`));

const lifetime = (durationMs: number) => sql`now() + ${durationMs / 1000} * interval '1 second'`;

// The enabled administrators.
const administrators = (db: Database | Transaction) =>
  db
    .select({ contactId: staffAccounts.contactId })
    .from(staffAccounts)
    .where(and(eq(staffAccounts.role, "ADMIN"), isNull(staffAccounts.disabledAt)));

// Whether someone can manage the team: the last administrator cannot be disabled or removed.
export async function hasAdministrator(db: Database | Transaction): Promise<boolean> {
  const [row] = await administrators(db).limit(1);
  return row !== undefined;
}

// The purge keeps a link for a day after its end, so all those of the last 24 hours are there.
async function passwordLinksOfTheDay(tx: Transaction): Promise<number> {
  const [row] = await tx
    .select({ links: count() })
    .from(staffLinks)
    .where(
      and(
        eq(staffLinks.purpose, "NEW_PASSWORD"),
        gt(staffLinks.createdAt, sql`now() - interval '24 hours'`),
      ),
    );
  return row?.links ?? 0;
}

// The token of a new link, or undefined when enough of them were already sent.
async function addLink(tx: Transaction, purpose: Purpose, email: string) {
  const [open] = await tx
    .select({ links: count() })
    .from(staffLinks)
    .where(and(eq(staffLinks.purpose, purpose), eq(staffLinks.email, email), isOpen()));
  if ((open?.links ?? 0) >= maxRecentLinks) {
    return undefined;
  }
  if (purpose === "NEW_PASSWORD" && (await passwordLinksOfTheDay(tx)) >= maxDailyPasswordLinks) {
    return undefined;
  }
  const token = createToken();
  await tx
    .insert(staffLinks)
    .values({ purpose, email, tokenHash: hashToken(token), expiresAt: lifetime(linkDurationMs) });
  return token;
}

// A link for the first administrator, as long as there is none. The caller checks that the email is
// the one chosen by the person who installed the application.
export async function createFirstAdminLink(
  db: Database,
  email: string,
): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    await lockLinks(tx);
    return (await hasAdministrator(tx))
      ? undefined
      : addLink(tx, "FIRST_ADMIN", email.toLowerCase());
  });
}

// The enabled account of this email, locked until the end of the transaction: it is neither disabled nor
// given another password between the check of a link and its use.
async function accountOf(tx: Transaction, email: string) {
  const [account] = await tx
    .select({
      contactId: staffAccounts.contactId,
      passwordChangedAt: staffAccounts.passwordChangedAt,
    })
    .from(staffAccounts)
    .innerJoin(contacts, eq(contacts.id, staffAccounts.contactId))
    .where(and(eq(contacts.email, email), isNull(staffAccounts.disabledAt)))
    .for("update", { of: staffAccounts });
  return account;
}

// A link to choose a new password, or undefined without an enabled account for this email: the caller
// must not tell the difference to the person who asked.
export async function createPasswordLink(
  db: Database,
  givenEmail: string,
): Promise<string | undefined> {
  const email = givenEmail.trim().toLowerCase();
  return db.transaction(async (tx) => {
    await lockLinks(tx);
    return (await accountOf(tx, email)) === undefined
      ? undefined
      : addLink(tx, "NEW_PASSWORD", email);
  });
}

export const invitationInput = z.object({
  email: z.email().max(254).toLowerCase(),
  name: z.string().trim().min(1).max(120),
  role: z.enum(staffRole.enumValues),
});

// Invites a person to the team, in the name of an administrator. The account exists once the person
// chooses their password. An earlier invitation keeps working until replaceInvitations, called once
// this one was sent.
export async function inviteStaff(
  db: Database,
  input: z.infer<typeof invitationInput>,
  invitedBy: string,
): Promise<Result<string, "IDENTITY_TAKEN" | "CLIENT_CONTACT">> {
  return db.transaction(async (tx) => {
    await lockLinks(tx);
    const refusal = await newAccountRefusal(tx, input.email);
    if (refusal !== undefined) {
      return fail(refusal);
    }
    const token = createToken();
    await tx.insert(staffLinks).values({
      ...input,
      purpose: "INVITATION",
      invitedBy,
      tokenHash: hashToken(token),
      expiresAt: lifetime(invitationDurationMs),
    });
    return succeed(token);
  });
}

// Ends the earlier invitations of the same email: the one of this token was sent. A later one stays, so
// two sent at the same time do not end each other.
export async function replaceInvitations(
  db: Database,
  email: string,
  token: string,
): Promise<void> {
  await db
    .update(staffLinks)
    .set({ closedAt: sql`now()` })
    .where(
      and(
        eq(staffLinks.purpose, "INVITATION"),
        eq(staffLinks.email, email),
        lt(
          staffLinks.createdAt,
          db
            .select({ createdAt: staffLinks.createdAt })
            .from(staffLinks)
            .where(eq(staffLinks.tokenHash, hashToken(token))),
        ),
        isOpen(),
      ),
    );
}

export interface Invitation {
  id: string;
  email: string;
  name: string | null;
  role: StaffRole | null;
  expiresAt: string;
}

// The invitations that still work: not those of a person added since in another way, nor those of
// someone who no longer manages the team.
export async function listInvitations(db: Database): Promise<Invitation[]> {
  const rows = await db
    .select({
      id: staffLinks.id,
      email: staffLinks.email,
      name: staffLinks.name,
      role: staffLinks.role,
      expiresAt: staffLinks.expiresAt,
    })
    .from(staffLinks)
    .where(
      and(
        eq(staffLinks.purpose, "INVITATION"),
        isOpen(),
        inArray(staffLinks.invitedBy, administrators(db)),
        notExists(
          db
            .select()
            .from(contacts)
            .where(and(eq(contacts.email, staffLinks.email), not(isUnmanaged))),
        ),
      ),
    )
    .orderBy(asc(staffLinks.email));
  return rows.map(({ id, email, name, role, expiresAt }) => ({
    id,
    email,
    name,
    role,
    expiresAt: expiresAt.toISOString(),
  }));
}

// Withdraws an invitation, such as one sent to a wrong address. Its email, or undefined when it is no
// longer open.
export async function withdrawInvitation(db: Database, id: string): Promise<string | undefined> {
  return db.transaction(async (tx) => {
    // The person may be using it at this very moment: either it is withdrawn, or their account exists.
    await lockLinks(tx);
    const [row] = await tx
      .update(staffLinks)
      .set({ closedAt: sql`now()` })
      .where(and(eq(staffLinks.id, id), eq(staffLinks.purpose, "INVITATION"), isOpen()))
      .returning({ email: staffLinks.email });
    return row?.email;
  });
}

// Withdraws a link that could not be sent, so it does not count among those of the person.
export async function withdrawLink(db: Database, token: string): Promise<void> {
  await db
    .update(staffLinks)
    .set({ closedAt: sql`now()` })
    .where(and(eq(staffLinks.tokenHash, hashToken(token)), isOpen()));
}

export interface OpenStaffLink {
  purpose: Purpose;
  email: string;
  name: string | null;
}

// Whether what the link is for can still be done. Without firstAdminEmail, no link creates the first
// administrator.
async function stillServes(
  tx: Transaction,
  link: { purpose: Purpose; email: string; invitedBy: string | null; createdAt: Date },
  firstAdminEmail: string | undefined,
): Promise<boolean> {
  if (link.purpose === "FIRST_ADMIN") {
    return link.email === firstAdminEmail?.toLowerCase() && !(await hasAdministrator(tx));
  }
  if (link.purpose === "INVITATION") {
    const managers = await administrators(tx);
    return (
      managers.some(({ contactId }) => contactId === link.invitedBy) &&
      (await newAccountRefusal(tx, link.email)) === undefined
    );
  }
  // A password changed since, by any way, ends the links sent before.
  const account = await accountOf(tx, link.email);
  return account !== undefined && account.passwordChangedAt <= link.createdAt;
}

// The link of this token, if it can still be used. Reading it changes nothing: mail services open the
// links of an email before the person does.
export async function findStaffLink(
  db: Database,
  token: string,
  firstAdminEmail?: string,
): Promise<OpenStaffLink | undefined> {
  return db.transaction(async (tx) => {
    const [link] = await tx
      .select()
      .from(staffLinks)
      .where(and(eq(staffLinks.tokenHash, hashToken(token)), isOpen()));
    return link !== undefined && (await stillServes(tx, link, firstAdminEmail))
      ? { purpose: link.purpose, email: link.email, name: link.name }
      : undefined;
  });
}

// Uses the link: the person chose their password, and their name when they create the first account.
// The link works once, and the other links of the person end with it. Undefined when the link can no
// longer be used.
export async function useStaffLink(
  db: Database,
  token: string,
  choice: { password: string; name?: string },
  firstAdminEmail?: string,
): Promise<OpenStaffLink | undefined> {
  const passwordHash = await hashPassword(choice.password);
  return db.transaction(async (tx) => {
    await lockLinks(tx);
    const [link] = await tx
      .select()
      .from(staffLinks)
      .where(and(eq(staffLinks.tokenHash, hashToken(token)), isOpen()));
    if (link === undefined || !(await stillServes(tx, link, firstAdminEmail))) {
      return undefined;
    }
    const { purpose, email } = link;
    const name = link.name ?? choice.name ?? email;
    if (!(await applyLink(tx, { purpose, email, name, role: link.role, passwordHash }))) {
      return undefined;
    }
    await tx
      .update(staffLinks)
      .set({ closedAt: sql`now()` })
      .where(and(eq(staffLinks.email, email), isOpen()));
    return { purpose, email, name };
  });
}

async function applyLink(
  tx: Transaction,
  link: {
    purpose: Purpose;
    email: string;
    name: string;
    role: StaffRole | null;
    passwordHash: string;
  },
): Promise<boolean> {
  const { purpose, email, name, passwordHash } = link;
  if (purpose === "FIRST_ADMIN") {
    // Their contact may exist: someone already added as one.
    await storeAccount(tx, { email, name, role: "ADMIN", passwordHash });
    return true;
  }
  if (purpose === "INVITATION") {
    return (await addAccount(tx, { email, name, role: link.role ?? "MEMBER", passwordHash })).ok;
  }
  const account = await accountOf(tx, email);
  return account !== undefined && storePassword(tx, account.contactId, passwordHash);
}
