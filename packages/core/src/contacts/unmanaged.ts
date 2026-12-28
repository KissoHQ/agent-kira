import { and, eq, ne, or, type SQL, sql } from "drizzle-orm";

import type { Transaction } from "../db/client.ts";
import { contacts, messages, requests } from "../db/schema.ts";

// A person the agent added, and that nobody of the team saved nor disabled: they may still become a
// contact of a client or a member of the team.
export const isUnmanaged = sql`(${contacts.selfRegistered} and ${contacts.disabledAt} is null)`;

export interface PersonIdentity {
  email?: string | undefined;
  slackUserId?: string | undefined;
}

const hasIdentity = ({ email, slackUserId }: PersonIdentity): SQL =>
  or(
    email === undefined ? undefined : eq(contacts.email, email),
    slackUserId === undefined ? undefined : eq(contacts.slackUserId, slackUserId),
  ) ?? sql`false`;

// The contact the agent already added for this person, if any.
export async function findUnmanaged(
  tx: Transaction,
  identity: PersonIdentity,
): Promise<string | undefined> {
  const [found] = await tx
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(isUnmanaged, hasIdentity(identity)))
    .orderBy(contacts.createdAt)
    .limit(1);
  return found?.id;
}

// Gives the requests and the messages of the contacts the agent added for this identity to the contact
// that takes it, then removes them: a person who wrote by Slack and by email becomes one contact.
export async function absorbUnmanaged(
  tx: Transaction,
  contactId: string,
  identity: PersonIdentity,
): Promise<void> {
  const [target] = await tx
    .select({ id: contacts.id })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .for("update");
  if (target === undefined) {
    return;
  }
  // Locked, so a message handled meanwhile waits, then finds the contact that stays.
  const absorbed = await tx
    .select({ id: contacts.id })
    .from(contacts)
    .where(and(isUnmanaged, hasIdentity(identity), ne(contacts.id, contactId)))
    .for("update");
  for (const { id } of absorbed) {
    // At most two, one for each identity, changed in the same transaction.
    /* oxlint-disable no-await-in-loop */
    await tx
      .update(requests)
      // Nothing happened to the request itself.
      .set({ requesterContactId: contactId, updatedAt: sql`${requests.updatedAt}` })
      .where(eq(requests.requesterContactId, id));
    await tx
      .update(messages)
      .set({ authorContactId: contactId })
      .where(eq(messages.authorContactId, id));
    await tx.delete(contacts).where(eq(contacts.id, id));
    /* oxlint-enable no-await-in-loop */
  }
}
