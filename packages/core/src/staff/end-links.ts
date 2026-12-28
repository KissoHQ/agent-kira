import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import type { Transaction } from "../db/client.ts";
import { contacts, staffLinks } from "../db/schema.ts";

// What ends the links of the accounts for good when an account changes: a link that would only wait
// could work again later, in the hands of someone else.

// One change of the links at a time, so two of them cannot both create the first administrator, nor go
// beyond the limits of the links. Taken before the rows of a contact or an account, always in this
// order. Ends with the transaction.
export async function lockLinks(tx: Transaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('staff_links'))`);
}

const ended = { closedAt: sql`now()` };

// The links that would still change the password of the account: one asked for before it was disabled,
// or before its password or email changed.
export async function endPasswordLinks(tx: Transaction, contactId: string): Promise<void> {
  const email = tx
    .select({ email: contacts.email })
    .from(contacts)
    .where(eq(contacts.id, contactId));
  await tx
    .update(staffLinks)
    .set(ended)
    .where(
      and(
        eq(staffLinks.purpose, "NEW_PASSWORD"),
        inArray(staffLinks.email, email),
        isNull(staffLinks.closedAt),
      ),
    );
}

// The invitations sent by someone who no longer manages the team, or whose password changed: someone
// else may have known the old one, and invited themselves.
export async function endInvitationsBy(tx: Transaction, contactId: string): Promise<void> {
  await tx
    .update(staffLinks)
    .set(ended)
    .where(and(eq(staffLinks.invitedBy, contactId), isNull(staffLinks.closedAt)));
}

// The invitations to an email that is now the one of a member or of a contact: they do not work again
// once this person has another email. The caller holds the lock of the links.
export async function endInvitationsTo(tx: Transaction, email: string): Promise<void> {
  await tx
    .update(staffLinks)
    .set(ended)
    .where(
      and(
        eq(staffLinks.purpose, "INVITATION"),
        eq(staffLinks.email, email),
        isNull(staffLinks.closedAt),
      ),
    );
}
