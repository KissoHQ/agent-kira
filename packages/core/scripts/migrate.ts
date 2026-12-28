import { configureRole } from "../src/db/app-role.ts";
import { connectDatabase } from "../src/db/client.ts";
import { migrateDatabase, migrationLockTimeoutMs } from "../src/db/migrate.ts";
import {
  appRole,
  loadAppDatabaseEnv,
  loadDatabaseEnv,
  loadPurgeDatabaseEnv,
  loadServerDatabaseEnv,
  purgeRole,
  serverRole,
} from "../src/env.ts";

const { DATABASE_URL } = loadDatabaseEnv();
const { APP_DATABASE_URL } = loadAppDatabaseEnv();
const { SERVER_DATABASE_URL } = loadServerDatabaseEnv();
const { PURGE_DATABASE_URL } = loadPurgeDatabaseEnv();
// A migration may build an index on a large table: it runs without the statement limit of the app.
const { db, close } = connectDatabase(DATABASE_URL, {
  statementTimeoutMs: 0,
  lockTimeoutMs: migrationLockTimeoutMs,
});
try {
  // For about 10 minutes, the time of a backup.
  await migrateDatabase(db, {
    attempts: 40,
    delayMs: 10_000,
    onBusy: () => {
      console.info("The database is in use, such as by a backup: the migrations wait.");
    },
  });
  await configureRole(db, appRole, APP_DATABASE_URL);
  await configureRole(db, serverRole, SERVER_DATABASE_URL);
  await configureRole(db, purgeRole, PURGE_DATABASE_URL);
  console.info("Database migrations applied and the roles of the application configured.");
} finally {
  await close();
}
