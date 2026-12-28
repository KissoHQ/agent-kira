import { existsSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { count, desc, eq, inArray, isNotNull, sql, sum } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "../db/client.ts";
import { attachments, events, filesToDelete, messages, requests } from "../db/schema.ts";
import { formatReference } from "../requests/reference.ts";
import { fail, type Result, succeed } from "../requests/views.ts";

// The files people attach through the widget take space on the server, under a quota: once it is
// full, new files are refused. They are kept as long as the team works on their request, then 7 days
// by default, and the daily purge deletes them. An administrator deletes any of them earlier from
// the web interface. A deleted file leaves its name, type, size and date with its message: only its
// content is gone.

export const defaultAttachmentRetentionDays = 7;

// Days a file is kept once its request is over, read from ATTACHMENT_RETENTION_DAYS by the purge, which deletes the files,
// and by the web interface, which tells the team: both read the same setting. An empty value means
// not set.
export const attachmentRetentionDays = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.coerce.number().int().min(1).max(36_500).default(defaultAttachmentRetentionDays),
);
export const filesPageSize = 50;

// Files are written by the widget under random UUIDs: any other name in the folder is never
// touched.
const storageRef = z.uuid();

export interface StoredFileRow {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
  // The request of the message the file came with, if it was filed.
  reference: string | null;
}

export interface StoredFiles {
  rows: StoredFileRow[];
  // Every stored file, on all pages, and the space they take.
  total: number;
  totalBytes: number;
  page: number;
}

// The files kept on the server, newest first, one page at a time.
export async function listStoredFiles(db: Database, page: number): Promise<StoredFiles> {
  const stored = isNotNull(attachments.storageRef);
  const [rows, [totals]] = await Promise.all([
    db
      .select({
        id: attachments.id,
        filename: attachments.filename,
        contentType: attachments.contentType,
        sizeBytes: attachments.sizeBytes,
        createdAt: attachments.createdAt,
        number: requests.number,
      })
      .from(attachments)
      .innerJoin(messages, eq(messages.id, attachments.messageId))
      .leftJoin(requests, eq(requests.id, messages.requestId))
      .where(stored)
      .orderBy(desc(attachments.createdAt), desc(attachments.id))
      .limit(filesPageSize)
      .offset((page - 1) * filesPageSize),
    db
      .select({ total: count(), totalBytes: sum(attachments.sizeBytes).mapWith(Number) })
      .from(attachments)
      .where(stored),
  ]);
  return {
    rows: rows.map((row) => ({
      id: row.id,
      filename: row.filename,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      createdAt: row.createdAt,
      reference: row.number === null ? null : formatReference(row.number),
    })),
    total: totals?.total ?? 0,
    totalBytes: totals?.totalBytes ?? 0,
    page,
  };
}

// Ends a statement whose "old" names the files to forget.
const forgetListed = sql`
  forgotten as (
    update ${attachments} set storage_ref = null from old where ${attachments.id} = old.id
  ), listed as (
    insert into ${filesToDelete} (storage_ref) select storage_ref from old on conflict do nothing
  )
  select storage_ref from old
`;

// Forgets where a file is stored, so it is no longer served, and returns where it was, for the
// caller to delete it from the folder. It is listed to be deleted at the same time. The old location is read in the same statement, so two
// administrators deleting the same file at once delete it once.
export async function forgetStoredFile(
  db: Database,
  id: string,
): Promise<Result<string, "NOT_FOUND">> {
  const result = await db.execute<{ storage_ref: string }>(sql`
    with old as (
      select ${attachments.id} as id, ${attachments.storageRef} as storage_ref
      from ${attachments}
      where ${attachments.id} = ${id} and ${attachments.storageRef} is not null
      for update
    ), ${forgetListed}
  `);
  const [row] = result.rows;
  return row === undefined ? fail("NOT_FOUND") : succeed(row.storage_ref);
}

const daysBefore = (now: Date, days: number) =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

// Forgets the files nobody needs any more, and returns where they were: those whose request has been
// over for longer than the retention, and those of a message that belongs to no request, counted
// from their reception. A request that waits for a person, or that was opened again, keeps its files.
export async function forgetOldFiles(
  db: Database,
  options: { retentionDays: number; now?: Date },
): Promise<string[]> {
  const limit = daysBefore(options.now ?? new Date(), options.retentionDays);
  const result = await db.execute<{ storage_ref: string }>(sql`
    with old as (
      select ${attachments.id} as id, ${attachments.storageRef} as storage_ref
      from ${attachments}
      join ${messages} on ${messages.id} = ${attachments.messageId}
      left join ${requests} on ${requests.id} = ${messages.requestId}
      where ${attachments.storageRef} is not null and ${attachments.createdAt} < ${limit}
        and case when ${requests.id} is null then ${messages.handledAt} is not null
          else ${requests.status} in ('RESOLVED', 'CLOSED') and not ${requests.needsReview}
            and not exists (
              select from ${events}
              where ${events.requestId} = ${requests.id} and ${events.type} = 'STATUS_CHANGED'
                and ${events.createdAt} >= ${limit}
            )
          end
      for update of ${sql.identifier("attachments")}
    ), ${forgetListed}
  `);
  return result.rows.map((row) => row.storage_ref);
}

export interface FileDeletion {
  deleted: number;
  failed: { storageRef: string; reason: string }[];
}

// Tells whether there was a file to delete.
async function deleteFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

// Deletes stored files from the folder. Every file is tried; those that cannot be deleted are
// returned with the reason, to be reported. A file already gone is not an error.
export async function deleteStoredFiles(
  folder: string,
  storageRefs: string[],
): Promise<FileDeletion> {
  const refs = storageRefs.filter((ref) => storageRef.safeParse(ref).success);
  // With a wrong folder, every file would look like one already gone.
  if (refs.length > 0 && !existsSync(folder)) {
    return {
      deleted: 0,
      failed: refs.map((ref) => ({
        storageRef: ref,
        reason: `${join(folder, ref)}: the folder does not exist`,
      })),
    };
  }
  const deletions = await Promise.allSettled(refs.map((ref) => deleteFile(join(folder, ref))));
  return {
    deleted: deletions.filter((each) => each.status === "fulfilled" && each.value).length,
    failed: refs.flatMap((ref, index) => {
      const deletion = deletions[index];
      return deletion?.status === "rejected"
        ? [{ storageRef: ref, reason: `${join(folder, ref)}: ${String(deletion.reason)}` }]
        : [];
    }),
  };
}

// Deletes the files listed to be deleted, or only those given, and takes off the list those that are
// gone.
export async function deleteForgottenFiles(
  db: Database,
  folder: string,
  only?: string[],
): Promise<FileDeletion> {
  const listed = await db
    .select({ storageRef: filesToDelete.storageRef })
    .from(filesToDelete)
    .where(only && inArray(filesToDelete.storageRef, only));
  const refs = listed.map((row) => row.storageRef);
  const deletion = await deleteStoredFiles(folder, refs);
  const left = new Set(deletion.failed.map((failure) => failure.storageRef));
  await db.delete(filesToDelete).where(
    inArray(
      filesToDelete.storageRef,
      refs.filter((ref) => !left.has(ref)),
    ),
  );
  return deletion;
}

// When a file was written, or undefined when it was deleted since the folder was listed.
async function writtenAt(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).mtimeMs;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

// Files in the folder that no message refers to, such as one received just before the server was cut.
// Only those older than the retention are listed: a file being received is written before its message is stored,
// and after an older copy of the database is put back, the files received since then are unknown to it,
// so the team has this time to notice and to save them.
export async function findOrphanFiles(
  db: Database,
  folder: string,
  options: { retentionDays: number; now?: Date },
): Promise<string[]> {
  const names = await readdir(folder).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  const candidates = names.filter((name) => storageRef.safeParse(name).success);
  if (candidates.length === 0) {
    return [];
  }
  const stored = await db
    .select({ storageRef: attachments.storageRef })
    .from(attachments)
    .where(isNotNull(attachments.storageRef));
  const known = new Set(stored.map((row) => row.storageRef));
  const limit = daysBefore(options.now ?? new Date(), options.retentionDays).getTime();
  const unknown = candidates.filter((name) => !known.has(name));
  const files = await Promise.all(
    unknown.map(async (name) => ({ name, written: await writtenAt(join(folder, name)) })),
  );
  return files
    .filter(({ written }) => written !== undefined && written < limit)
    .map(({ name }) => name);
}
