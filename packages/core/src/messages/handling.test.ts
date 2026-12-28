import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { messages, requests } from "../db/schema.ts";
import { type ChannelMessage, storeInboundMessage, storeOutboundMessage } from "./inbox.ts";
import {
  countAttempt,
  forgetAttempt,
  emailSourceOf,
  giveUpReplies,
  handledAtOf,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  markReplySent,
  messageToResume,
  requestReferenceOf,
} from "./handling.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const message = (externalId: string): ChannelMessage => ({
  channel: "EMAIL",
  conversationExternalId: "<thread@acme.example>",
  externalId,
  sender: "alice.martin@acme.example",
  bodyText: "Le panier se vide.",
  raw: { id: externalId },
  sentAt: new Date("2026-10-29T09:00:00Z"),
});

describe("message handling", () => {
  it("lists the inbound messages not handled yet, oldest first", async () => {
    const first = await storeInboundMessage(getAppDatabase(), message("<1@acme.example>"));
    const second = await storeInboundMessage(getAppDatabase(), message("<2@acme.example>"));
    await storeOutboundMessage(getAppDatabase(), message("<reply@requests.example>"));

    const unhandled = await listUnhandledMessages(getAppDatabase(), "EMAIL");

    expect(unhandled.map((m) => m.messageId)).toEqual([first.messageId, second.messageId]);
    expect(unhandled[0]).toMatchObject({
      externalId: "<1@acme.example>",
      conversationExternalId: "<thread@acme.example>",
    });
    expect(await listUnhandledMessages(getAppDatabase(), "SLACK")).toEqual([]);
  });

  it("loads one message to go on with it, without the source, which can be large", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), {
      ...message("<1@acme.example>"),
      subject: "Panier",
      raw: { id: "<1@acme.example>", source: "RnJvbTog" },
    });

    expect(await messageToResume(getAppDatabase(), stored.messageId)).toEqual({
      externalId: "<1@acme.example>",
      conversationExternalId: "<thread@acme.example>",
      sender: "alice.martin@acme.example",
      subject: "Panier",
      receivedAt: expect.any(Date),
      isHandled: false,
      pendingReply: null,
      raw: { id: "<1@acme.example>" },
    });
    const [listed] = await listUnhandledMessages(getAppDatabase(), "EMAIL");
    expect(listed).toMatchObject({ sender: "alice.martin@acme.example" });
    expect(listed).not.toHaveProperty("raw");
    await markHandled(getAppDatabase(), stored.messageId, "Votre demande est REQ-0001.");
    expect(await messageToResume(getAppDatabase(), stored.messageId)).toMatchObject({
      isHandled: true,
      pendingReply: "Votre demande est REQ-0001.",
    });
    expect(await messageToResume(getAppDatabase(), randomUUID())).toBeUndefined();
    expect(await emailSourceOf(getAppDatabase(), stored.messageId)).toBe("RnJvbTog");
  });

  it("no longer lists a handled message", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), message("<1@acme.example>"));

    await markHandled(getAppDatabase(), stored.messageId);

    expect(await listUnhandledMessages(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("counts the attempts", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), message("<1@acme.example>"));

    expect(await countAttempt(getAppDatabase(), stored.messageId)).toBe(1);
    expect(await countAttempt(getAppDatabase(), stored.messageId)).toBe(2);
    await forgetAttempt(getAppDatabase(), stored.messageId);
    expect(await countAttempt(getAppDatabase(), stored.messageId)).toBe(2);
    const [unhandled] = await listUnhandledMessages(getAppDatabase(), "EMAIL");
    expect(unhandled?.handlingAttempts).toBe(2);
  });

  it("keeps the answer of a handled message until the channel has sent it", async () => {
    const answered = await storeInboundMessage(getAppDatabase(), message("<1@acme.example>"));
    const silent = await storeInboundMessage(getAppDatabase(), message("<2@acme.example>"));

    await markHandled(getAppDatabase(), answered.messageId, "Votre demande est REQ-0001.");
    await markHandled(getAppDatabase(), silent.messageId);

    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([
      {
        messageId: answered.messageId,
        sender: "alice.martin@acme.example",
        externalId: "<1@acme.example>",
        conversationExternalId: "<thread@acme.example>",
        reply: "Votre demande est REQ-0001.",
      },
    ]);
    expect(await listPendingReplies(getAppDatabase(), "SLACK")).toEqual([]);

    await markReplySent(getAppDatabase(), answered.messageId);

    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("gives up the answers a channel did not send, and leaves to a person those without a request", async () => {
    const [request] = await getDatabase()
      .insert(requests)
      .values({ title: "Panier", type: "BUG", sourceChannel: "EMAIL" })
      .returning();
    const [filed, unfiled, answered] = [
      await storeInboundMessage(getAppDatabase(), message("<1@acme.example>")),
      await storeInboundMessage(getAppDatabase(), message("<2@acme.example>")),
      await storeInboundMessage(getAppDatabase(), message("<3@acme.example>")),
    ];
    await getDatabase()
      .update(messages)
      .set({ requestId: request?.id ?? null })
      .where(eq(messages.id, filed.messageId));
    await markHandled(getAppDatabase(), filed.messageId, "Votre demande est REQ-0001.");
    await markHandled(getAppDatabase(), unfiled.messageId, "Oui, c'est possible.");
    await markHandled(getAppDatabase(), answered.messageId);

    expect(await giveUpReplies(getAppDatabase(), "SLACK")).toBe(0);
    expect(await giveUpReplies(getAppDatabase(), "EMAIL")).toBe(2);

    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
    const left = await listUnhandledMessages(getAppDatabase(), "EMAIL");
    expect(left.map(({ messageId }) => messageId)).toEqual([unfiled.messageId]);
  });

  it("never replaces the answer of a message already handled", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), message("<1@acme.example>"));

    const first = await markHandled(getAppDatabase(), stored.messageId, "Première réponse");
    const second = await markHandled(getAppDatabase(), stored.messageId, "Seconde réponse");

    const [pending] = await listPendingReplies(getAppDatabase(), "EMAIL");
    expect(pending?.reply).toBe("Première réponse");
    // The caller knows the second answer was not kept, so it does not send it.
    expect([first, second]).toEqual([true, false]);
  });

  it("gives the reference of the request a message is filed under, and none otherwise", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), message("<2@acme.example>"));

    expect(await requestReferenceOf(getAppDatabase(), stored.messageId)).toBeUndefined();
  });

  it("tells when a message was handled, and nothing before", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), message("<3@acme.example>"));

    expect(await handledAtOf(getAppDatabase(), stored.messageId)).toBeUndefined();
    await markHandled(getAppDatabase(), stored.messageId);
    expect(await handledAtOf(getAppDatabase(), stored.messageId)).toBeInstanceOf(Date);
  });
});
