import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { slackCursors } from "../db/schema.ts";
import { storeInboundMessage } from "./inbox.ts";
import { getSlackCursor, listSlackThreads, saveSlackCursor } from "./slack-cursor.ts";

useTestDatabase();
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
      { channel: "C1", threadTs: "1793000000.000100", lastMessageAt: evening },
    ]);
  });
});
