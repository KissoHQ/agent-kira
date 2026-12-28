import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { attachments, conversations, messages } from "../db/schema.ts";
import {
  type ChannelMessage,
  conversationOfMessage,
  cutText,
  maxBodyTextLength,
  maxSubjectLength,
  storeInboundMessage,
  storeOutboundMessage,
} from "./inbox.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const slackMessage: ChannelMessage = {
  channel: "SLACK",
  conversationExternalId: "C1:1793000000.000100",
  externalId: "C1:1793000000.000100",
  sender: "U000000CHLOE",
  bodyText: "Le panier se vide.",
  raw: { type: "app_mention" },
  sentAt: new Date("2026-10-28T09:00:00Z"),
};

describe("storeInboundMessage", () => {
  it("stores a received message with its conversation", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), slackMessage);

    expect(stored.isNew).toBe(true);
    const [message] = await getDatabase().select().from(messages);
    expect(message).toMatchObject({
      id: stored.messageId,
      direction: "INBOUND",
      raw: { type: "app_mention" },
    });
  });

  it("returns the same message, not new, when the channel delivers it again", async () => {
    const first = await storeInboundMessage(getAppDatabase(), slackMessage);
    const again = await storeInboundMessage(getAppDatabase(), slackMessage);

    expect(again).toEqual({ messageId: first.messageId, isNew: false });
    expect(await getDatabase().select().from(messages)).toHaveLength(1);
  });

  it("stores a message with characters that PostgreSQL refuses", async () => {
    await storeInboundMessage(getAppDatabase(), {
      ...slackMessage,
      subject: "Panier\0",
      bodyText: `Le panier\0 ${"😀".slice(0, 1)}`,
      raw: { text: "Le panier\0", half: "😀".slice(1) },
      attachments: [{ filename: "a\0.png", contentType: "image/png\0", sizeBytes: 1 }],
    });

    const [message] = await getDatabase().select().from(messages);
    expect(message).toMatchObject({
      subject: "Panier\u{FFFD}",
      bodyText: "Le panier\u{FFFD} \u{FFFD}",
      raw: { text: "Le panier\u{FFFD}", half: "\u{FFFD}" },
    });
    expect(await getDatabase().select().from(attachments)).toMatchObject([
      { filename: "a\u{FFFD}.png" },
    ]);
  });

  it("groups the messages of a thread in one conversation", async () => {
    await storeInboundMessage(getAppDatabase(), slackMessage);
    await storeOutboundMessage(getAppDatabase(), {
      ...slackMessage,
      externalId: "C1:1793000001.000200",
      sender: "agent",
    });

    expect(await getDatabase().select().from(conversations)).toHaveLength(1);
    const directions = (await getDatabase().select().from(messages))
      .map((m) => m.direction)
      .toSorted((a, b) => a.localeCompare(b));
    expect(directions).toEqual(["INBOUND", "OUTBOUND"]);
  });
});

describe("cutText", () => {
  it("keeps a text within the limit as it is", () => {
    expect(cutText("Bonjour", 7)).toBe("Bonjour");
  });

  it("keeps the beginning of a longer text, with a mark, within the limit", () => {
    const cut = cutText("a".repeat(50), 20);
    expect(cut).toBe(`${"a".repeat(16)} […]`);
    expect(cut).toHaveLength(20);
  });

  it("never separates the two halves of an emoji", () => {
    const cut = cutText(`${"a".repeat(15)}😀😀😀`, 20);
    expect(cut).toBe(`${"a".repeat(15)} […]`);
    expect(cut.isWellFormed()).toBe(true);
  });

  it("keeps the beginning of a letter under countless accents", () => {
    const cut = cutText(`e${"\u0301".repeat(500)}`, 200);
    expect(cut).toHaveLength(200);
  });

  it.each([
    ["a flag", "🇫🇷"],
    ["a family", "👨‍👩‍👧"],
    ["a letter and its accent", "e\u0301"],
  ])("never cuts %s in two", (_, character) => {
    const text = `${"a".repeat(16 - character.length + 1)}${character}${"b".repeat(20)}`;

    expect(cutText(text, 20)).toBe(`${"a".repeat(16 - character.length + 1)} […]`);
    expect(cutText(`a${text.slice(2)}`, 20)).toContain(character);
  });
});

describe("text limits", () => {
  it("stores the beginning of a long message and subject, and keeps the original whole", async () => {
    const longBody = "panier ".repeat(5000);
    const stored = await storeInboundMessage(getAppDatabase(), {
      ...slackMessage,
      subject: "s".repeat(2000),
      bodyText: longBody,
      raw: { text: longBody },
    });

    const [message] = await getDatabase().select().from(messages);
    expect(message?.id).toBe(stored.messageId);
    expect(message?.bodyText).toHaveLength(maxBodyTextLength);
    expect(message?.bodyText.endsWith(" […]")).toBe(true);
    expect(message?.subject).toHaveLength(maxSubjectLength);
    expect(message?.raw).toEqual({ text: longBody });
    const [conversation] = await getDatabase().select().from(conversations);
    expect(conversation?.subject).toHaveLength(maxSubjectLength);
  });
});

describe("attachments", () => {
  it("stores the description of the attached files, once", async () => {
    const withFile = {
      ...slackMessage,
      attachments: [{ filename: "capture.png", contentType: "image/png", sizeBytes: 2048 }],
    };

    await storeInboundMessage(getAppDatabase(), withFile);
    await storeInboundMessage(getAppDatabase(), withFile);

    const stored = await getDatabase().select().from(attachments);
    expect(stored.map((file) => [file.filename, file.contentType, file.sizeBytes])).toEqual([
      ["capture.png", "image/png", 2048],
    ]);
  });

  it("adds those that only a later delivery names, unless the message was erased meanwhile", async () => {
    const named = [{ filename: "capture.png", contentType: "image/png", sizeBytes: 2048 }];
    const { messageId } = await storeInboundMessage(getAppDatabase(), slackMessage);
    const other = { ...slackMessage, externalId: "C1:1793000000.000200" };
    await storeInboundMessage(getAppDatabase(), other);
    await getDatabase()
      .update(messages)
      .set({ sender: "erased" })
      .where(eq(messages.externalId, other.externalId));

    await storeInboundMessage(getAppDatabase(), { ...slackMessage, attachments: named });
    await storeInboundMessage(getAppDatabase(), { ...other, attachments: named });

    expect(await getDatabase().select().from(attachments)).toMatchObject([
      { messageId, ...named[0] },
    ]);
  });
});

describe("a second delivery with files", () => {
  const named = [{ filename: "capture.png", contentType: "image/png", sizeBytes: 2048 }];

  it("adds them once when two come at the same time", async () => {
    await storeInboundMessage(getAppDatabase(), slackMessage);
    const delivery = { ...slackMessage, attachments: named };

    await Promise.all(
      Array.from({ length: 4 }, () => storeInboundMessage(getAppDatabase(), delivery)),
    );

    expect(await getDatabase().select().from(attachments)).toHaveLength(1);
  });

  it("adds none on another channel, where it could be of someone else", async () => {
    const email = { ...slackMessage, channel: "EMAIL" as const };
    await storeInboundMessage(getAppDatabase(), email);

    await storeInboundMessage(getAppDatabase(), { ...email, attachments: named });

    expect(await getDatabase().select().from(attachments)).toEqual([]);
  });
});

describe("conversationOfMessage", () => {
  it("finds the conversation of a message by its ID", async () => {
    await storeInboundMessage(getAppDatabase(), slackMessage);

    expect(await conversationOfMessage(getAppDatabase(), "SLACK", slackMessage.externalId)).toBe(
      slackMessage.conversationExternalId,
    );
    expect(await conversationOfMessage(getAppDatabase(), "SLACK", "unknown")).toBeUndefined();
  });
});
