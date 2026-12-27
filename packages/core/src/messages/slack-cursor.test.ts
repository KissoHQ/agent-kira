import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { messages, requests, slackCursors } from "../db/schema.ts";
import { storeInboundMessage } from "./inbox.ts";
import {
  getSlackCursor,
  isKnownSlackMember,
  listSlackThreads,
  saveSlackCursor,
} from "./slack-cursor.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const noon = new Date("2026-12-20T12:00:00Z");
const evening = new Date("2026-12-20T18:00:00Z");

const message = (channel: "SLACK" | "WIDGET", id: string, sentAt: Date) => ({
  channel,
  conversationExternalId: channel === "SLACK" ? "C1:1793000000.000100" : "token",
  externalId: id,
  sender: "UALICE",
  bodyText: "Bonjour",
  raw: {},
  sentAt,
});

describe("the cursor of Slack", () => {
  it("moves forward only, apart for each workspace", async () => {
    const db = getServerDatabase();
    expect(await getSlackCursor(db, "T1")).toBeUndefined();

    await saveSlackCursor(db, "T1", evening);
    await saveSlackCursor(db, "T1", noon);

    expect(await getSlackCursor(db, "T1")).toEqual(evening);
    expect(await getSlackCursor(db, "T2")).toBeUndefined();
  });

  it("is out of reach of the web interface", async () => {
    await expect(getAppDatabase().select().from(slackCursors)).rejects.toMatchObject({
      cause: { code: "42501" },
    });
  });
});

describe("listSlackThreads", () => {
  it("gives the threads of Slack with the time of their last message", async () => {
    await storeInboundMessage(getServerDatabase(), message("SLACK", "1", evening));
    await storeInboundMessage(getServerDatabase(), message("SLACK", "2", noon));
    await storeInboundMessage(getServerDatabase(), message("WIDGET", "3", noon));

    expect(await listSlackThreads(getServerDatabase())).toEqual([
      { channel: "C1", threadTs: "1793000000.000100", lastMessageAt: evening, isOpen: false },
    ]);
  });

  it("tells whether a request of the thread still waits for the team", async () => {
    const { messageId } = await storeInboundMessage(
      getServerDatabase(),
      message("SLACK", "1", noon),
    );
    await storeInboundMessage(getServerDatabase(), message("SLACK", "2", evening));
    const [request] = await getDatabase()
      .insert(requests)
      .values({ title: "Panier", type: "BUG", sourceChannel: "SLACK" })
      .returning({ id: requests.id });
    await getDatabase()
      .update(messages)
      .set({ requestId: request?.id ?? null })
      .where(eq(messages.id, messageId));
    const isOpen = async () => (await listSlackThreads(getServerDatabase()))[0]?.isOpen;

    expect(await isOpen()).toBe(true);
    await getDatabase().update(requests).set({ status: "RESOLVED" });
    expect(await isOpen()).toBe(false);
  });
});

describe("isKnownSlackMember", () => {
  it.each([
    ["the team of the event", { team: "T1" }, true],
    ["the team of the person, before that of the event", { team: "T1", user_team: "T2" }, false],
    [
      "a message read again, whose team proves nothing",
      { team: "T1", is_team_unproved: true },
      false,
    ],
    ["no team, such as an emptied payload", {}, false],
  ])("reads %s", async (_, raw, isKnown) => {
    await storeInboundMessage(getServerDatabase(), { ...message("SLACK", "1", noon), raw });

    expect(await isKnownSlackMember(getServerDatabase(), "UALICE", "T1")).toBe(isKnown);
    expect(await isKnownSlackMember(getServerDatabase(), "UBOB", "T1")).toBe(false);
  });
});
