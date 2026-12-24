import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { describeError } from "../describe-error.ts";
import * as schema from "./schema.ts";

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface DatabaseConnection {
  db: Database;
  close: () => Promise<void>;
}

export interface ConnectionOptions {
  // Called once for each connection that fails, waiting in the pool or in use, such as when the
  // database restarts.
  onError?: (error: Error) => void;
  // Longest run of one statement, in milliseconds; 0 for none, as for migrations.
  statementTimeoutMs?: number;
}

// A request waits at most this long for a connection, instead of forever when the database is down.
const connectionTimeoutMs = 10_000;
// Every statement of the application takes well under a second. A longer one is stopped, so it
// cannot hold a connection and its locks while the others wait.
const defaultStatementTimeoutMs = 30_000;
// No transaction waits on the model or on the network: one left open is a bug, and its locks are
// released after this delay.
const idleInTransactionTimeoutMs = 60_000;
// A silent connection is probed after this delay: when the machine of the database vanished without
// closing it, the statement waiting for an answer fails instead of waiting forever.
const keepAliveDelayMs = 10_000;
// Time left to the holder of a failed connection to give it back to the pool.
const releaseDelayMs = 1000;

// drizzle-orm does not give back the connection of a transaction whose very first statement failed:
// its place in the pool would be lost, and after ten of them no request would get a connection.
function giveBack(client: PoolClient): void {
  try {
    client.release(true);
  } catch {
    // Already given back, as after any other failure.
  }
}

export function connectDatabase(
  databaseUrl: string,
  options: ConnectionOptions = {},
): DatabaseConnection {
  const onError =
    options.onError ??
    ((error) => {
      console.error(`Database connection lost: ${describeError(error)}`);
    });
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: connectionTimeoutMs,
    statement_timeout: options.statementTimeoutMs ?? defaultStatementTimeoutMs,
    idle_in_transaction_session_timeout: idleInTransactionTimeoutMs,
    keepAlive: true,
    keepAliveInitialDelayMillis: keepAliveDelayMs,
  });
  // Without a listener, node-postgres raises the failure of a connection as an uncaught error, which
  // stops the whole process. The pool only listens to the connections that wait in it: a transaction
  // between two statements, or one that is starting, needs this one.
  pool.on("connect", (client) => {
    let isLost = false;
    client.on("error", (error) => {
      if (isLost) {
        return;
      }
      isLost = true;
      onError(error);
      setTimeout(() => {
        giveBack(client);
      }, releaseDelayMs).unref();
    });
  });
  // Already reported by the listener of its connection.
  pool.on("error", () => {});
  return {
    db: drizzle({ client: pool, schema }),
    close: () => pool.end(),
  };
}

// Whether the database answers, for the readiness checks of the servers.
export async function pingDatabase(db: Database): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}
