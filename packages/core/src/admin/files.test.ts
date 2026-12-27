import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  rmdir,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, usePurgeTestDatabase, useTestDatabase } from "../../test/database.ts";
import { bruno, storeMessage } from "../../test/fixtures.ts";
import { attachments, events, filesToDelete, messages, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import {
  attachmentRetentionDays,
  deleteForgottenFiles,
  deleteStoredFiles,
  findOrphanFiles,
  forgetOldFiles,
  forgetStoredFile,
  listStoredFiles,
} from "./files.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getPurgeDatabase = usePurgeTestDatabase();

let folder: string;

beforeEach(async () => {
  await seedDatabase(getDatabase());
  folder = await mkdtemp(join(tmpdir(), "files-"));
});

// A file the widget stored, on disk and in the database, received at the given time.
async function storedFile(createdAt: Date) {
  const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Capture" });
  const storageRef = randomUUID();
  await writeFile(join(folder, storageRef), "image");
  const [row] = await getDatabase()
    .insert(attachments)
    .values({
      messageId,
      filename: "capture.png",
      contentType: "image/png",
      sizeBytes: 5,
      storageRef,
      createdAt,
    })
    .returning({ id: attachments.id });
  if (row === undefined) {
    throw new Error("The file was not stored");
  }
  return { id: row.id, storageRef, messageId };
}

// A file received at some time, whose request got its status at another one.
async function fileOfRequest(request: {
  status: "NEW" | "RESOLVED" | "CLOSED";
  since: Date;
  received: Date;
  needsReview?: boolean;
}) {
  const file = await storedFile(request.received);
  const [row] = await getDatabase()
    .insert(requests)
    .values({
      title: "Capture",
      type: "BUG",
      sourceChannel: "WIDGET",
      status: request.status,
      needsReview: request.needsReview ?? false,
    })
    .returning({ id: requests.id });
  const requestId = row?.id ?? "";
  await getDatabase().update(messages).set({ requestId }).where(eq(messages.id, file.messageId));
  await getDatabase().insert(events).values({
    requestId,
    type: "STATUS_CHANGED",
    actorType: "HUMAN",
    createdAt: request.since,
  });
  return file;
}

describe("stored files", () => {
  it("lists the stored files with the space they take, newest first", async () => {
    await storedFile(new Date("2026-11-01T10:00:00Z"));
    const newest = await storedFile(new Date("2026-11-10T10:00:00Z"));

    const listed = await listStoredFiles(getAppDatabase(), 1);

    expect(listed).toMatchObject({ total: 2, totalBytes: 10, page: 1 });
    expect(listed.rows[0]).toMatchObject({
      id: newest.id,
      filename: "capture.png",
      reference: null,
    });
  });

  it("forgets a file once, and keeps its name, type and size", async () => {
    const file = await storedFile(new Date());

    const first = await forgetStoredFile(getAppDatabase(), file.id);
    const again = await forgetStoredFile(getAppDatabase(), file.id);

    expect(first).toEqual({ ok: true, value: file.storageRef });
    expect(again).toEqual({ ok: false, error: "NOT_FOUND" });
    const [row] = await getDatabase().select().from(attachments).where(eq(attachments.id, file.id));
    expect(row).toMatchObject({ filename: "capture.png", sizeBytes: 5, storageRef: null });
    expect((await listStoredFiles(getAppDatabase(), 1)).total).toBe(0);
  });

  describe("forgetOldFiles, 7 days after the request is over", () => {
    const now = new Date("2026-11-20T12:00:00Z");
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const forget = () => forgetOldFiles(getPurgeDatabase(), { retentionDays: 7, now });

    it.each(["RESOLVED", "CLOSED"] as const)("forgets those of a %s request", async (status) => {
      const received = daysAgo(60);
      const over = await fileOfRequest({ status, since: daysAgo(8), received });
      await fileOfRequest({ status, since: daysAgo(6), received });

      expect(await forget()).toEqual([over.storageRef]);
      expect((await listStoredFiles(getAppDatabase(), 1)).total).toBe(1);
      expect(await forget()).toEqual([]);
    });

    it("keeps those the team may still need, however old", async () => {
      const received = daysAgo(300);
      await fileOfRequest({ status: "NEW", since: daysAgo(200), received });
      const waiting = { status: "CLOSED", needsReview: true } as const;
      await fileOfRequest({ ...waiting, since: daysAgo(200), received });
      // Sent after the request was closed.
      await fileOfRequest({ status: "CLOSED", since: daysAgo(200), received: daysAgo(2) });

      expect(await forget()).toEqual([]);
    });

    it("counts from the reception for a message that has no request", async () => {
      const handledAt = daysAgo(8);
      const old = await storedFile(daysAgo(8));
      const recent = await storedFile(daysAgo(6));
      await getDatabase()
        .update(messages)
        .set({ handledAt })
        .where(inArray(messages.id, [old.messageId, recent.messageId]));
      // Not handled yet, such as after a long failure: it can still make a request.
      await storedFile(daysAgo(8));

      expect(await forget()).toEqual([old.storageRef]);
    });
  });

  it("deletes the files from the folder, and never a name that is not one of its files", async () => {
    const file = await storedFile(new Date());
    await writeFile(join(folder, "notes.txt"), "keep");

    const result = await deleteStoredFiles(folder, [file.storageRef, "../notes.txt", randomUUID()]);

    expect(result).toEqual({ deleted: 1, failed: [] });
    expect(await readdir(folder)).toEqual(["notes.txt"]);
  });

  it("keeps a forgotten file on the list until it is gone from the folder", async () => {
    const file = await storedFile(new Date());
    const other = await storedFile(new Date());
    await forgetStoredFile(getAppDatabase(), file.id);
    await forgetStoredFile(getAppDatabase(), other.id);
    // A folder in its place: its deletion fails, whatever the rights of who runs the tests.
    await unlink(join(folder, file.storageRef));
    await mkdir(join(folder, file.storageRef));

    const first = await deleteForgottenFiles(getPurgeDatabase(), folder);
    expect(first).toEqual({
      deleted: 1,
      failed: [
        {
          storageRef: file.storageRef,
          reason: expect.stringContaining(join(folder, file.storageRef)),
        },
      ],
    });
    await rmdir(join(folder, file.storageRef));
    await writeFile(join(folder, file.storageRef), "image");

    expect(await deleteForgottenFiles(getPurgeDatabase(), folder, [other.storageRef])).toEqual({
      deleted: 0,
      failed: [],
    });
    expect(await deleteForgottenFiles(getPurgeDatabase(), folder)).toEqual({
      deleted: 1,
      failed: [],
    });
    expect(await getDatabase().select().from(filesToDelete)).toEqual([]);
    expect(await readdir(folder)).toEqual([]);
  });

  it("keeps the list when the folder does not exist, such as with a wrong setting", async () => {
    const file = await storedFile(new Date());
    await forgetStoredFile(getAppDatabase(), file.id);

    const result = await deleteForgottenFiles(getPurgeDatabase(), join(folder, "missing"));

    expect(result).toMatchObject({ deleted: 0, failed: [{ storageRef: file.storageRef }] });
    expect(await getDatabase().select().from(filesToDelete)).toHaveLength(1);
  });

  it("finds the files no message refers to, once they are as old as the retention", async () => {
    const now = new Date();
    const kept = await storedFile(now);
    const orphan = randomUUID();
    const receivedSinceTheCopy = randomUUID();
    await writeFile(join(folder, orphan), "lost");
    await writeFile(join(folder, receivedSinceTheCopy), "new");
    // Listed in the folder, and gone when its date is read.
    await symlink(join(folder, "gone"), join(folder, randomUUID()));
    const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    await utimes(join(folder, orphan), daysAgo(8), daysAgo(8));
    await utimes(join(folder, kept.storageRef), daysAgo(8), daysAgo(8));
    await utimes(join(folder, receivedSinceTheCopy), daysAgo(6), daysAgo(6));
    const options = { retentionDays: 7, now };

    expect(await findOrphanFiles(getPurgeDatabase(), folder, options)).toEqual([orphan]);
    expect(await findOrphanFiles(getPurgeDatabase(), join(folder, "missing"), options)).toEqual([]);
  });

  it("reads the retention from the setting, 7 days unless set", () => {
    expect(attachmentRetentionDays.parse(undefined)).toBe(7);
    expect(attachmentRetentionDays.parse("")).toBe(7);
    expect(attachmentRetentionDays.parse("90")).toBe(90);
    expect(attachmentRetentionDays.safeParse("0").success).toBe(false);
    expect(attachmentRetentionDays.safeParse("quarante").success).toBe(false);
  });
});
