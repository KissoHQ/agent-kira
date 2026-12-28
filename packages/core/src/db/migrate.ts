import { fileURLToPath } from "node:url";

import { migrate } from "drizzle-orm/node-postgres/migrator";

import type { Database } from "./client.ts";
import { isLockTimeout } from "./errors.ts";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

// While a migration waits for a table that something else holds, such as a backup, everyone else waits
// behind it: it gives up after this time, and lets the others go first.
export const migrationLockTimeoutMs = 5000;

export interface MigrationRetries {
  attempts: number;
  delayMs: number;
  onBusy: () => void;
}

// Applies the migrations not applied yet, in order. Running it again changes nothing: they are applied
// together or not at all.
export async function migrateDatabase(
  db: Database,
  { attempts, delayMs, onBusy }: MigrationRetries = { attempts: 1, delayMs: 0, onBusy: () => {} },
): Promise<void> {
  try {
    await migrate(db, { migrationsFolder });
  } catch (error) {
    if (attempts <= 1 || !isLockTimeout(error)) {
      throw error;
    }
    onBusy();
    await new Promise((resolve) => {
      setTimeout(resolve, delayMs);
    });
    await migrateDatabase(db, { attempts: attempts - 1, delayMs, onBusy });
  }
}
