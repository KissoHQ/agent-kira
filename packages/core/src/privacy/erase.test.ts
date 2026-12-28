import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, usePurgeTestDatabase, useTestDatabase } from "../../test/database.ts";
import { staffAccount } from "../../test/staff-account.ts";
import { alice, bruno, classified, storeMessage, testEmbedder } from "../../test/fixtures.ts";
import {
  attachments,
  contacts,
  events,
  messages,
  requestEmbeddings,
  requests,
  staffLinks,
  staffSessions,
} from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { storeInboundMessage, storeOutboundMessage, unreadableSender } from "../messages/inbox.ts";
import { createRequest, requestClarification } from "../requests/commands.ts";
import { embedRequests } from "../requests/request-embeddings.ts";
import { prepareTurn } from "../requests/turn.ts";
import { openSession } from "../staff/sessions.ts";
import { erasedText, erasePerson, personInput, purgeOldData } from "./erase.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getPurgeDatabase = usePurgeTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

// A message with a file, as Slack delivers it.
const deliverOnSlack = (id: number) =>
  storeInboundMessage(getAppDatabase(), {
    channel: "SLACK",
    conversationExternalId: "C1:1",
    externalId: `C1:${id}`,
    sender: "UBRUNO",
    bodyText: "Bonjour",
    raw: {},
    attachments: [{ filename: "a.png", contentType: "image/png", sizeBytes: 1 }],
    sentAt: new Date(),
  });

// A request of the person, with a file, a question asked to them and the answer of the agent.
async function requestOf(sender: string, text: string, thread: string) {
  const messageId = await storeMessage(getDatabase(), { sender, bodyText: text, thread });
  const turn = classified(
    await prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null }),
    { title: `Titre de ${sender}`, summary: `Résumé de ${sender}` },
    text,
  );
  const created = await createRequest(getAppDatabase(), turn, { projectKey: "PORTAL" });
  if (!created.ok) {
    throw new Error(created.error);
  }
  return { messageId, turn, reference: created.value.request.reference };
}

describe("erasePerson", () => {
  it("erases the emails that could not be read and say they come from the person", async () => {
    const unreadable = (from: string, thread: string) =>
      storeMessage(getDatabase(), {
        channel: "EMAIL",
        sender: unreadableSender,
        bodyText: `Expéditeur indiqué, non vérifié : ${from}`,
        thread,
      });
    const own = await unreadable(`Bruno <${bruno.toUpperCase()}>`, "unread-1");
    const quoted = await unreadable(`'${bruno}'`, "unread-3");
    const other = await unreadable(`jean-${bruno}`, "unread-2");
    const person = personInput.parse({ email: bruno });

    expect(await erasePerson(getDatabase(), person, true)).toMatchObject({
      value: { messages: 2, unreadable: 2 },
    });

    const texts = await getDatabase()
      .select({ id: messages.id, text: messages.bodyText })
      .from(messages);
    expect(texts.find(({ id }) => id === own)?.text).toBe(erasedText);
    expect(texts.find(({ id }) => id === quoted)?.text).toBe(erasedText);
    expect(texts.find(({ id }) => id === other)?.text).toContain("jean-");
  });

  it("shows what it will erase without writing anything, then erases only that person", async () => {
    const own = await requestOf(bruno, "Mon numéro est le 06 12 34 56 78.", "t-bruno");
    const [stored] = await getDatabase()
      .select({ externalId: messages.externalId })
      .from(messages)
      .where(eq(messages.id, own.messageId));
    await storeOutboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "t-bruno",
      externalId: "<answer@requests.example>",
      sender: "agent@requests.example",
      bodyText: "Bonjour Bruno, votre demande est enregistrée.",
      raw: { to: bruno },
      sentAt: new Date(),
      inReplyTo: stored?.externalId,
    });
    await getDatabase().insert(attachments).values({
      messageId: own.messageId,
      filename: "facture.pdf",
      contentType: "application/pdf",
      sizeBytes: 3,
      storageRef: "0b4c1f9e-5c43-4c1d-9d8e-2f3a4b5c6d7e",
    });
    const other = await requestOf("chloe.durand@initech.example", "Le CRM est lent.", "t-chloe");
    await embedRequests(getDatabase(), testEmbedder, undefined);
    const person = personInput.parse({ email: " Bruno.Leroy@Globex.example " });

    const preview = await erasePerson(getDatabase(), person, false);
    expect(preview).toEqual({
      ok: true,
      value: {
        contact: true,
        messages: 1,
        unreadable: 0,
        answers: 1,
        requests: 1,
        events: 2,
        attachments: 1,
        storageRefs: ["0b4c1f9e-5c43-4c1d-9d8e-2f3a4b5c6d7e"],
      },
    });
    const [untouched] = await getDatabase()
      .select({ text: messages.bodyText })
      .from(messages)
      .where(eq(messages.id, own.messageId));
    expect(untouched?.text).toBe("Mon numéro est le 06 12 34 56 78.");

    await erasePerson(getDatabase(), person, true);

    const texts = await getDatabase()
      .select({
        id: messages.id,
        text: messages.bodyText,
        sender: messages.sender,
        raw: messages.raw,
      })
      .from(messages);
    expect(texts.find((row) => row.id === own.messageId)).toEqual({
      id: own.messageId,
      text: erasedText,
      sender: "erased",
      raw: {},
    });
    expect(texts.filter((row) => row.text === erasedText)).toHaveLength(2);
    expect(texts.find((row) => row.id === other.messageId)?.text).toBe("Le CRM est lent.");
    const [erasedRequest, otherRequest] = await getDatabase()
      .select()
      .from(requests)
      .orderBy(requests.number);
    expect(erasedRequest).toMatchObject({
      title: "Demande effacée à la demande de la personne",
      summary: null,
      description: null,
      status: "NEW",
      type: "BUG",
    });
    expect(otherRequest?.title).toBe("Titre de chloe.durand@initech.example");
    const embedded = await getDatabase()
      .select({ id: requestEmbeddings.requestId })
      .from(requestEmbeddings);
    expect(embedded).toEqual([{ id: otherRequest?.id }]);
    const [created] = await getDatabase()
      .select({ data: events.data })
      .from(events)
      .where(eq(events.requestId, erasedRequest?.id ?? ""));
    expect(created?.data).toEqual({ status: "NEW" });
    expect(await getDatabase().select().from(attachments)).toEqual([]);
    const [contact] = await getDatabase()
      .select()
      .from(contacts)
      .where(eq(contacts.id, erasedRequest?.requesterContactId ?? ""));
    expect(contact).toMatchObject({ name: null, slackUserId: null });
    expect(contact?.email).toMatch(/^erased-.+@erased\.invalid$/);
    expect(contact?.disabledAt).not.toBeNull();
  });

  it("removes a question asked to the person from the history", async () => {
    const messageId = await storeMessage(getDatabase(), { sender: alice, bodyText: "Ça bloque." });
    const turn = classified(
      await prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null }),
    );
    await requestClarification(getAppDatabase(), turn);
    // Until December 2026, the history kept the question.
    const data = { question: "Alice, quel est votre login ?" };
    const [{ requestId } = { requestId: "" }] = await getDatabase()
      .select({ requestId: events.requestId })
      .from(events);
    await getDatabase()
      .insert(events)
      .values({ requestId, type: "CLARIFICATION_REQUESTED", actorType: "AGENT", messageId, data });

    await erasePerson(getDatabase(), personInput.parse({ email: alice }), true);

    const asked = await getDatabase()
      .select({ data: events.data })
      .from(events)
      .where(eq(events.type, "CLARIFICATION_REQUESTED"));
    expect(asked).toEqual([{ data: {} }, { data: {} }]);
  });

  it("erases the messages of a sender who is no contact, by their address", async () => {
    const messageId = await storeMessage(getDatabase(), {
      sender: "someone@unknown.example",
      bodyText: "Je m'appelle Jean Dupont.",
    });

    const erased = await erasePerson(
      getDatabase(),
      personInput.parse({ email: "someone@unknown.example" }),
      true,
    );

    expect(erased).toMatchObject({ ok: true, value: { contact: false, messages: 1 } });
    const [row] = await getDatabase()
      .select({ text: messages.bodyText })
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(row?.text).toBe(erasedText);
  });

  it("closes a message being handled, so the agent cannot file its text after the erasure", async () => {
    const messageId = await storeMessage(getDatabase(), {
      sender: bruno,
      bodyText: "Mon numéro est le 06 12 34 56 78.",
    });
    // The agent read the message before the erasure, and files it after.
    const turn = classified(
      await prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null }),
      { title: "Numéro de Bruno" },
    );

    await erasePerson(getDatabase(), personInput.parse({ email: bruno }), true);

    await expect(createRequest(getAppDatabase(), turn, { projectKey: "PORTAL" })).rejects.toThrow(
      /closed while the agent handled it/,
    );
    expect(await getDatabase().select().from(requests)).toEqual([]);
    const [row] = await getDatabase()
      .select({ handledAt: messages.handledAt })
      .from(messages)
      .where(eq(messages.id, messageId));
    expect(row?.handledAt).not.toBeNull();
  });

  it("empties the original payloads of the conversations of the person, and keeps the others' text", async () => {
    const own = await storeMessage(getDatabase(), {
      sender: bruno,
      bodyText: "Bonjour",
      thread: "t-shared",
    });
    const colleague = await storeMessage(getDatabase(), {
      sender: "claire@globex.example",
      bodyText: "Je confirme ce que dit Bruno.",
      thread: "t-shared",
    });
    await getDatabase()
      .update(messages)
      .set({ raw: { source: "Bruno a écrit : 06 12 34 56 78" }, handledAt: new Date() })
      .where(eq(messages.id, colleague));

    await erasePerson(getDatabase(), personInput.parse({ email: bruno }), true);

    const rows = await getDatabase()
      .select({ id: messages.id, raw: messages.raw, text: messages.bodyText })
      .from(messages);
    expect(rows.find((row) => row.id === colleague)).toEqual({
      id: colleague,
      raw: {},
      text: "Je confirme ce que dit Bruno.",
    });
    expect(rows.find((row) => row.id === own)?.text).toBe(erasedText);
  });

  it("lets a message come while its sender is erased", async () => {
    await deliverOnSlack(1);
    const person = personInput.parse({ slackUserId: "UBRUNO" });

    // The same message delivered again, and new ones, during the erasures.
    const outcomes = await Promise.allSettled(
      Array.from({ length: 12 }, (_, turn) =>
        turn % 3 === 0
          ? erasePerson(getDatabase(), person, true)
          : deliverOnSlack(turn % 3 === 1 ? 1 : turn),
      ),
    );

    expect(outcomes.filter(({ status }) => status === "rejected")).toEqual([]);
  });

  it("refuses to erase the contact of an account of the team", async () => {
    await staffAccount(getAppDatabase(), {
      email: "dana.support@team.example",
      name: "Dana",
      password: "a long staff password",
    });

    expect(
      await erasePerson(
        getDatabase(),
        personInput.parse({ email: "dana.support@team.example" }),
        true,
      ),
    ).toEqual({ ok: false, error: "STAFF_ACCOUNT" });
  });

  it("keeps the history append-only outside an erasure, even for the owner", async () => {
    await requestOf(bruno, "Le portail plante.", "t-1");

    await expect(getDatabase().execute(sql`update events set data = '{}'`)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("append-only") },
    });
    await expect(getDatabase().execute(sql`delete from events`)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("append-only") },
    });
  });

  it("needs exactly one way to name the person", () => {
    expect(personInput.safeParse({}).success).toBe(false);
    expect(personInput.safeParse({ email: bruno, slackUserId: "U0BRUNO" }).success).toBe(false);
  });
});

// An invitation that ends, or was used, at these dates.
const invitationTo = (email: string, expiresAt: string, closedAt?: string) => ({
  purpose: "INVITATION" as const,
  email,
  tokenHash: email,
  expiresAt: new Date(expiresAt),
  closedAt: closedAt === undefined ? null : new Date(closedAt),
});

describe("purgeOldData", () => {
  it("deletes old sessions and old sources, and keeps the recent ones and the texts", async () => {
    const contactId = await staffAccount(getAppDatabase(), {
      email: "dana.support@team.example",
      name: "Dana",
      password: "a long staff password",
    });
    const now = new Date("2026-11-19T12:00:00Z");
    await openSession(getAppDatabase(), contactId, new Date("2026-08-01T08:00:00Z"));
    // Ended for less than a month: it still tells a browser the person used.
    await openSession(getAppDatabase(), contactId, new Date("2026-10-21T08:00:00Z"));
    await openSession(getAppDatabase(), contactId, now);
    const oldMessage = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Ancien" });
    const recentMessage = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Récent" });
    await getDatabase()
      .update(messages)
      .set({ raw: { source: "…" }, handledAt: now, receivedAt: new Date("2025-01-01T00:00:00Z") })
      .where(eq(messages.id, oldMessage));
    await getDatabase()
      .update(messages)
      .set({ raw: { source: "…" }, handledAt: now })
      .where(eq(messages.id, recentMessage));

    const purged = await purgeOldData(getPurgeDatabase(), { sourceRetentionDays: 365, now });

    expect(purged).toEqual({ sessions: 1, links: 0, sources: 1 });
    expect(await getDatabase().select().from(staffSessions)).toHaveLength(2);
    const rows = await getDatabase()
      .select({ id: messages.id, raw: messages.raw, text: messages.bodyText })
      .from(messages);
    expect(rows.find((row) => row.id === oldMessage)).toMatchObject({ raw: {}, text: "Ancien" });
    expect(rows.find((row) => row.id === recentMessage)?.raw).toEqual({ source: "…" });
  });

  it("deletes the links ended for more than a day, with the address they were sent to", async () => {
    const now = new Date("2026-11-19T12:00:00Z");
    await getDatabase()
      .insert(staffLinks)
      .values([
        invitationTo("expired@team.example", "2026-11-18T11:00:00Z"),
        invitationTo("used@team.example", "2026-11-20T11:00:00Z", "2026-11-18T11:00:00Z"),
        invitationTo("open@team.example", "2026-11-20T11:00:00Z"),
        invitationTo("just-ended@team.example", "2026-11-19T11:00:00Z"),
      ]);

    const purged = await purgeOldData(getPurgeDatabase(), { sourceRetentionDays: 365, now });

    expect(purged.links).toBe(2);
    const kept = await getDatabase().select({ email: staffLinks.email }).from(staffLinks);
    expect(kept.map(({ email }) => email).toSorted()).toEqual([
      "just-ended@team.example",
      "open@team.example",
    ]);
  });

  it("empties the payload of old answers, which name their recipient", async () => {
    const now = new Date("2026-11-19T12:00:00Z");
    await storeMessage(getDatabase(), { sender: bruno, bodyText: "Question", thread: "t-old" });
    await storeOutboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "t-old",
      externalId: "<old-answer@requests.example>",
      sender: "agent@requests.example",
      bodyText: "Réponse",
      raw: { to: bruno },
      sentAt: new Date("2025-01-01T00:00:00Z"),
    });
    await getDatabase()
      .update(messages)
      .set({ receivedAt: new Date("2025-01-01T00:00:00Z") })
      .where(eq(messages.direction, "OUTBOUND"));

    await purgeOldData(getPurgeDatabase(), { sourceRetentionDays: 365, now });

    const [answer] = await getDatabase()
      .select({ raw: messages.raw, text: messages.bodyText })
      .from(messages)
      .where(eq(messages.direction, "OUTBOUND"));
    expect(answer).toEqual({ raw: {}, text: "Réponse" });
  });

  it("keeps the payload of what still waits, and of the last day whatever the date asked", async () => {
    const now = new Date();
    const raw = { source: "…" };
    const old = new Date("2025-01-01T00:00:00Z");
    const stored = async (bodyText: string, values: Partial<typeof messages.$inferInsert>) => {
      const id = await storeMessage(getDatabase(), { sender: bruno, bodyText });
      await getDatabase()
        .update(messages)
        .set({ raw, ...values })
        .where(eq(messages.id, id));
    };
    await stored("à traiter", { receivedAt: old });
    await stored("réponse à envoyer", {
      receivedAt: old,
      handledAt: now,
      pendingReply: "Bien reçu",
    });
    await stored("d'aujourd'hui", { receivedAt: now, handledAt: now });
    await stored("fini", { receivedAt: old, handledAt: now });

    const nextYear = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    await getPurgeDatabase().execute(sql`select empty_message_sources(${nextYear.toISOString()})`);

    const emptied = await getDatabase()
      .select({ text: messages.bodyText })
      .from(messages)
      .where(sql`${messages.raw} = '{}'`);
    expect(emptied).toEqual([{ text: "fini" }]);
  });
});
