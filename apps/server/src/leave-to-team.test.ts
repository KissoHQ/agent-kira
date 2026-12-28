import {
  events,
  listPendingReplies,
  listUnhandledMessages,
  markHandled,
  storeInboundMessage,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { expect, it, vi } from "vitest";

import { leaveToTeam } from "./leave-to-team.ts";

const getDatabase = useTestDatabase();
const getServerDatabase = useServerTestDatabase();

const received = async (channel: "SLACK" | "EMAIL", id: string) => {
  const { messageId } = await storeInboundMessage(getServerDatabase(), {
    channel,
    conversationExternalId: id,
    externalId: id,
    sender: "U1",
    bodyText: "Le panier se vide",
    raw: {},
    sentAt: new Date(),
  });
  return messageId;
};

it("gives the team what an unplugged channel left without an answer, and leaves the others", async () => {
  const db = getServerDatabase();
  await received("SLACK", "waiting");
  await markHandled(db, await received("SLACK", "unsent"), "Une réponse jamais partie");
  await markHandled(db, await received("SLACK", "answered"));
  await received("EMAIL", "other");
  const logger = {
    info: vi.fn<(message: string) => void>(),
    error: (_: string, error: unknown) => {
      throw error;
    },
  };
  const leave = () => leaveToTeam(() => db, "SLACK", { logger, isStopping: () => false });

  await leave();
  await leave();

  const filed = await getDatabase().select({ data: events.data }).from(events);
  const reasons = filed.map(({ data }) => JSON.stringify(data)).filter((d) => /UNPLUGGED/.test(d));
  expect(reasons).toHaveLength(2);
  expect(await listUnhandledMessages(db, "SLACK")).toEqual([]);
  expect(await listPendingReplies(db, "SLACK")).toEqual([]);
  expect(await listUnhandledMessages(db, "EMAIL")).toHaveLength(1);
  expect(logger.info).toHaveBeenCalledTimes(1);
});

it("leaves alone the messages received since the channel was plugged in again", async () => {
  const db = getServerDatabase();
  await received("SLACK", "waiting");
  await markHandled(db, await received("SLACK", "unsent"), "Bientôt envoyée");
  const options = { logger: { info: () => {}, error: () => {} }, isStopping: () => false };

  await leaveToTeam(() => db, "SLACK", { ...options, before: new Date(Date.now() - 60_000) });

  expect(await listUnhandledMessages(db, "SLACK")).toHaveLength(1);
  expect(await listPendingReplies(db, "SLACK")).toHaveLength(1);
});

it("tells that it did nothing when the server stops first", async () => {
  await received("SLACK", "waiting");
  const options = { logger: { info: () => {}, error: () => {} }, isStopping: () => true };

  expect(await leaveToTeam(getServerDatabase, "SLACK", options)).toBe(false);
  expect(await listUnhandledMessages(getServerDatabase(), "SLACK")).toHaveLength(1);
});

it("tries again when the database does not answer", async () => {
  await received("SLACK", "waiting");
  let calls = 0;
  const error = vi.fn<(message: string, error: unknown) => void>();

  const isDone = await leaveToTeam(
    () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("The database is down");
      }
      return getServerDatabase();
    },
    "SLACK",
    { logger: { info: () => {}, error }, isStopping: () => false, retryDelaysMs: [1] },
  );

  expect(isDone).toBe(true);
  expect(error).toHaveBeenCalledTimes(1);
  expect(await listUnhandledMessages(getServerDatabase(), "SLACK")).toEqual([]);
});
