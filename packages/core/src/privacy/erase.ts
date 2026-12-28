import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "../db/client.ts";
import {
  attachments,
  contacts,
  conversations,
  events,
  filesToDelete,
  messages,
  requestEmbeddings,
  requests,
  staffAccounts,
} from "../db/schema.ts";
import { unreadableSender } from "../messages/inbox.ts";
import { fail, type Result, succeed } from "../requests/views.ts";
import { endedLinkRetentionMs } from "../staff/links.ts";
import { endedSessionRetentionMs } from "../staff/sessions.ts";

// Erasing the personal data of a person who asks for it (GDPR, article 17). Nothing is deleted
// that the history needs: what the person wrote and who they are is replaced, so the requests keep
// their type, status, project and dates for the team and its figures.

export const erasedText = "[effacé à la demande de la personne]";
const erasedTitle = "Demande effacée à la demande de la personne";

export const personInput = z
  .object({
    email: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().trim().toLowerCase().pipe(z.email()).optional(),
    ),
    slackUserId: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[UW][A-Z0-9]{2,20}$/)
        .optional(),
    ),
  })
  .refine((person) => (person.email === undefined) !== (person.slackUserId === undefined), {
    message: "Give either an email address or a Slack member ID",
  });
export type PersonInput = z.output<typeof personInput>;

export interface Erasure {
  contact: boolean;
  messages: number;
  // Among them, the emails that could not be read and say they come from the person.
  unreadable: number;
  answers: number;
  requests: number;
  events: number;
  attachments: number;
  // Files the widget stored for the person, to delete from the attachments folder, and listed for it.
  storageRefs: string[];
}

// The whole addresses of a text, so the one of a person is not found inside another one. Some mail
// clients write one between apostrophes.
const addressesIn = (text: string): string[] =>
  (text.toLowerCase().match(/[^\s<>()[\]",;:]+@[^\s<>()[\]",;:]+/g) ?? []).flatMap((address) => [
    address,
    address.replace(/^'(.*)'$/, "$1"),
  ]);

// What an erasure removes, read and written in one transaction. With apply false, nothing is
// written, so the team sees first what the erasure will touch.
export async function erasePerson(
  ownerDb: Database,
  person: PersonInput,
  apply: boolean,
): Promise<Result<Erasure, "STAFF_ACCOUNT">> {
  return ownerDb.transaction(async (tx) => {
    const identity = person.email ?? person.slackUserId ?? "";
    const [contact] = await tx
      .select({ id: contacts.id, staff: staffAccounts.contactId })
      .from(contacts)
      .leftJoin(staffAccounts, eq(staffAccounts.contactId, contacts.id))
      .where(
        person.email === undefined
          ? eq(contacts.slackUserId, identity)
          : eq(contacts.email, identity),
      );
    // An account of the team is managed in the interface: its owner signs the history of others.
    if (contact?.staff != null) {
      return fail("STAFF_ACCOUNT");
    }

    // Their address is not proved, and only the text holds it.
    const unreadable =
      person.email === undefined
        ? []
        : await tx
            .select({ id: messages.id, bodyText: messages.bodyText })
            .from(messages)
            .where(
              and(
                eq(messages.channel, "EMAIL"),
                eq(messages.sender, unreadableSender),
                sql`strpos(lower(${messages.bodyText}), ${identity}) > 0`,
              ),
            );
    const unreadableIds = unreadable
      .filter(({ bodyText }) => addressesIn(bodyText).includes(identity))
      .map(({ id }) => id);

    const byPerson = and(
      eq(messages.direction, "INBOUND"),
      or(
        eq(messages.sender, identity),
        contact && eq(messages.authorContactId, contact.id),
        inArray(messages.id, unreadableIds),
      ),
    );
    // Before the messages, as when one is stored: locked the other way round, the two could wait for
    // each other, and one would be given up. A conversation that starts meanwhile comes after the
    // erasure.
    const locked = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        inArray(
          conversations.id,
          tx.select({ id: messages.conversationId }).from(messages).where(byPerson),
        ),
      )
      .orderBy(conversations.id)
      .for("update");
    // Locked, so an agent handling one of them waits for the erasure, then finds it closed.
    const written = await tx
      .select({
        id: messages.id,
        externalId: messages.externalId,
        conversationId: messages.conversationId,
      })
      .from(messages)
      .where(
        and(
          byPerson,
          inArray(
            messages.conversationId,
            locked.map(({ id }) => id),
          ),
        ),
      )
      .for("update");
    const writtenIds = written.map((row) => row.id);
    const answers =
      written.length === 0
        ? []
        : await tx
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.direction, "OUTBOUND"),
                inArray(
                  messages.inReplyTo,
                  written.map((row) => row.externalId),
                ),
              ),
            );
    const created =
      writtenIds.length === 0
        ? []
        : await tx
            .select({ requestId: events.requestId })
            .from(events)
            .where(and(eq(events.type, "CREATED"), inArray(events.messageId, writtenIds)));
    const madeByContact =
      contact === undefined
        ? []
        : await tx
            .select({ requestId: requests.id })
            .from(requests)
            .where(eq(requests.requesterContactId, contact.id));
    const requestIds = [...new Set([...created, ...madeByContact].map((row) => row.requestId))];
    const files =
      writtenIds.length === 0
        ? []
        : await tx
            .select({ id: attachments.id, storageRef: attachments.storageRef })
            .from(attachments)
            .where(inArray(attachments.messageId, writtenIds));
    const touchedEvents =
      requestIds.length === 0 && writtenIds.length === 0
        ? []
        : await tx
            .select({ id: events.id })
            .from(events)
            .where(
              or(
                requestIds.length === 0 ? sql`false` : inArray(events.requestId, requestIds),
                writtenIds.length === 0 ? sql`false` : inArray(events.messageId, writtenIds),
              ),
            );

    const erasure: Erasure = {
      contact: contact !== undefined,
      messages: written.length,
      unreadable: unreadableIds.length,
      answers: answers.length,
      requests: requestIds.length,
      events: touchedEvents.length,
      attachments: files.length,
      storageRefs: files.flatMap((file) => (file.storageRef === null ? [] : [file.storageRef])),
    };
    if (!apply) {
      return succeed(erasure);
    }

    // Lets this transaction, and only it, remove text from the history.
    await tx.execute(sql`set local request_agent.erasing = 'on'`);
    const textMessages = [...writtenIds, ...answers.map((row) => row.id)];
    if (textMessages.length > 0) {
      await tx
        .update(messages)
        .set({ bodyText: erasedText, subject: null, raw: {}, pendingReply: null })
        .where(inArray(messages.id, textMessages));
    }
    if (writtenIds.length > 0) {
      // A message not handled yet is closed: the agent no longer handles it nor answers it.
      await tx
        .update(messages)
        .set({ sender: "erased", handledAt: sql`coalesce(${messages.handledAt}, now())` })
        .where(inArray(messages.id, writtenIds));
    }
    if (written.length > 0) {
      const conversationIds = [...new Set(written.map((row) => row.conversationId))];
      await tx
        .update(conversations)
        .set({ subject: null })
        .where(inArray(conversations.id, conversationIds));
      // The original payloads of the other messages of these conversations, such as an email of a
      // colleague that quotes the person, are emptied too. Their text stays, as written by their
      // own author. A message still to handle or to answer keeps the payload it needs.
      await tx
        .update(messages)
        .set({ raw: {} })
        .where(
          and(
            inArray(messages.conversationId, conversationIds),
            or(eq(messages.direction, "OUTBOUND"), isNotNull(messages.handledAt)),
            isNull(messages.pendingReply),
            ne(messages.raw, {}),
          ),
        );
    }
    if (erasure.storageRefs.length > 0) {
      await tx
        .insert(filesToDelete)
        .values(erasure.storageRefs.map((storageRef) => ({ storageRef })))
        .onConflictDoNothing();
    }
    if (files.length > 0) {
      await tx.delete(attachments).where(
        inArray(
          attachments.id,
          files.map((file) => file.id),
        ),
      );
    }
    if (requestIds.length > 0) {
      // Locked in the order of their numbers, as everywhere, so two actions cannot block each other.
      await tx
        .select({ id: requests.id })
        .from(requests)
        .where(inArray(requests.id, requestIds))
        .orderBy(requests.number)
        .for("update");
      await tx
        .update(requests)
        .set({ title: erasedTitle, summary: null, description: null })
        .where(inArray(requests.id, requestIds));
      // The meaning of a text is computed from it: it goes with it. After the text, so one computed
      // meanwhile is either deleted here or refused.
      await tx.delete(requestEmbeddings).where(inArray(requestEmbeddings.requestId, requestIds));
    }
    if (touchedEvents.length > 0) {
      // Removes the texts kept in the details: a title, a question, and changed texts.
      await tx
        .update(events)
        .set({
          data: sql`((${events.data} - 'title') - 'question') #- '{changes,title}' #- '{changes,summary}' #- '{changes,description}'`,
        })
        .where(
          inArray(
            events.id,
            touchedEvents.map((row) => row.id),
          ),
        );
    }
    if (contact !== undefined) {
      await tx
        .update(contacts)
        .set({
          email: `erased-${contact.id}@erased.invalid`,
          name: null,
          role: null,
          slackUserId: null,
          disabledAt: sql`coalesce(${contacts.disabledAt}, now())`,
        })
        .where(eq(contacts.id, contact.id));
    }
    return succeed(erasure);
  });
}

export interface Purge {
  sessions: number;
  links: number;
  sources: number;
}

// Keeps no data longer than the system needs it: sessions of the web interface that ended more
// than a month ago, links sent by email that ended more than a day ago, and the original payload of messages handled and answered long ago, and of the
// answers sent long ago, which name their recipient. Their text stays, so the requests keep their
// messages.
export async function purgeOldData(
  purgeDb: Database,
  options: { sourceRetentionDays: number; now?: Date },
): Promise<Purge> {
  const now = options.now ?? new Date();
  const sessionLimit = new Date(now.getTime() - endedSessionRetentionMs);
  const linkLimit = new Date(now.getTime() - endedLinkRetentionMs);
  const sourceLimit = new Date(now.getTime() - options.sourceRetentionDays * 24 * 60 * 60 * 1000);
  return purgeDb.transaction(async (tx) => {
    const sessions = await tx.execute(
      sql`delete from staff_sessions where expires_at < ${sessionLimit} or revoked_at < ${sessionLimit}`,
    );
    const links = await tx.execute(
      sql`delete from staff_links where expires_at < ${linkLimit} or closed_at < ${linkLimit}`,
    );
    const sources = await tx.execute<{ emptied: number }>(
      sql`select empty_message_sources(${sourceLimit}) as emptied`,
    );
    return {
      sessions: sessions.rowCount ?? 0,
      links: links.rowCount ?? 0,
      sources: sources.rows[0]?.emptied ?? 0,
    };
  });
}
