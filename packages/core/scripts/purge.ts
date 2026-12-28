// Deletes the data the system no longer needs: sessions of the web interface that ended more than
// a month ago, links sent by email that ended more than a day ago, the original payload of messages handled more than a set number of days ago, 365 by
// default, and the files attached through the widget whose request has been over for more than
// ATTACHMENT_RETENTION_DAYS, 7 by default. The texts of the messages, and the name, type and size of
// each file, stay. Files left in the folder that no message refers to are deleted too, at the same age.
// Meant to run once a day, as the service purge of compose.production.yaml does.
// It connects with the request_agent_purge role (PURGE_DATABASE_URL), which can do this and nothing
// else, and deletes the files from ATTACHMENTS_DIR.
// Usage: pnpm db:purge [--source-retention-days 365]
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import {
  attachmentRetentionDays,
  deleteForgottenFiles,
  deleteStoredFiles,
  findOrphanFiles,
  forgetOldFiles,
} from "../src/admin/files.ts";
import { connectDatabase } from "../src/db/client.ts";
import { loadPurgeDatabaseEnv } from "../src/env.ts";
import { purgeOldData } from "../src/privacy/erase.ts";

const { values } = parseArgs({
  options: { "source-retention-days": { type: "string", default: "365" } },
});
const sourceDays = z.coerce.number().int().min(1).safeParse(values["source-retention-days"]);
if (!sourceDays.success) {
  console.error("--source-retention-days must be a whole number of days, at least 1");
  process.exit(1);
}
const attachmentDays = attachmentRetentionDays.safeParse(process.env.ATTACHMENT_RETENTION_DAYS);
if (!attachmentDays.success) {
  console.error("ATTACHMENT_RETENTION_DAYS must be a whole number of days, at least 1");
  process.exit(1);
}
const attachmentsDir = process.env.ATTACHMENTS_DIR;
if (attachmentsDir !== undefined && attachmentsDir !== "" && !isAbsolute(attachmentsDir)) {
  console.error("ATTACHMENTS_DIR must be an absolute path");
  process.exit(1);
}

const { PURGE_DATABASE_URL } = loadPurgeDatabaseEnv();
const { db, close } = connectDatabase(PURGE_DATABASE_URL, { statementTimeoutMs: 0 });
try {
  const purged = await purgeOldData(db, { sourceRetentionDays: sourceDays.data });
  console.info(
    `Sessions deleted: ${purged.sessions}. Links deleted: ${purged.links}. Message sources emptied: ${purged.sources}.`,
  );
  if (attachmentsDir === undefined || attachmentsDir === "") {
    console.info("ATTACHMENTS_DIR is not set: no file is kept, none to delete.");
  } else {
    const retentionDays = attachmentDays.data;
    await forgetOldFiles(db, { retentionDays });
    // With those whose deletion failed before.
    const old = await deleteForgottenFiles(db, attachmentsDir);
    // Those that just failed are no longer known to a message either.
    const tried = new Set(old.failed.map(({ storageRef }) => storageRef));
    const unknown = await findOrphanFiles(db, attachmentsDir, { retentionDays });
    const orphans = await deleteStoredFiles(
      attachmentsDir,
      unknown.filter((name) => !tried.has(name)),
    );
    const total = old.deleted + orphans.deleted;
    console.info(`Files deleted: ${total} (${old.deleted} old, ${orphans.deleted} orphan).`);
    const failed = [...old.failed, ...orphans.failed];
    if (failed.length > 0) {
      console.error("These files could not be deleted; the next purge tries them again:");
      console.error(failed.map(({ reason }) => reason).join("\n"));
      process.exitCode = 1;
    }
  }
} finally {
  await close();
}
