import { sql } from "drizzle-orm";

import { describe, expect, inject, it } from "vitest";

import { useTestDatabase } from "../../test/database.ts";
import { connectDatabase } from "./client.ts";
import { migrateDatabase } from "./migrate.ts";

const getDatabase = useTestDatabase();

describe("migrateDatabase", () => {
  it("lets go of the tables while a backup holds them, and tries again", async () => {
    const { db, close } = connectDatabase(inject("testDatabaseUrl"), { lockTimeoutMs: 20 });
    const backup = Promise.withResolvers<void>();
    const isHeld = Promise.withResolvers<void>();
    let waits = 0;

    // The table where the migrations applied are listed, which each run reads.
    const holding = getDatabase().transaction(async (tx) => {
      await tx.execute(sql`lock table drizzle.__drizzle_migrations in access exclusive mode`);
      isHeld.resolve();
      await backup.promise;
    });
    await isHeld.promise;
    await expect(migrateDatabase(db)).rejects.toThrow(/Failed query/);
    await migrateDatabase(db, {
      attempts: 50,
      delayMs: 20,
      onBusy: () => {
        waits += 1;
        backup.resolve();
      },
    });

    await holding;
    expect(waits).toBeGreaterThan(0);
    await close();
  });
});
