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
  // Longest wait of a statement for a lock that another one holds. No limit by default.
  lockTimeoutMs?: number;
}

// A request waits at most this long for a connection, instead of forever when the database is down.
const connectionTimeoutMs = 10_000;
// Every statement of the application takes well under a second. A longer one is stopped, so it
// cannot hold a connection and its locks while the others wait.
const defaultStatementTimeoutMs = 30_000;
// No transaction waits on the model or on the network: one left open is a bug, and its locks are
// released after this delay.
const idleInTransactionTimeoutMs = 60_000;
// Time left to the database to stop a statement itself. Beyond, its machine vanished without closing
// the connection: the system would take about 15 minutes to notice it (tcp_retries2 of Linux).
const queryTimeoutMarginMs = 5000;
// The message of node-postgres for a statement that got no answer in time.
const noAnswer = "Query read timeout";
// A silent connection is probed after this delay, so one whose other end vanished does not stay open.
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
  const statementTimeoutMs = options.statementTimeoutMs ?? defaultStatementTimeoutMs;
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: connectionTimeoutMs,
    statement_timeout: statementTimeoutMs,
    ...(statementTimeoutMs > 0 && { query_timeout: statementTimeoutMs + queryTimeoutMarginMs }),
    idle_in_transaction_session_timeout: idleInTransactionTimeoutMs,
    ...(options.lockTimeoutMs !== undefined && { lock_timeout: options.lockTimeoutMs }),
    keepAlive: true,
    keepAliveInitialDelayMillis: keepAliveDelayMs,
  });
  // Without a listener, node-postgres raises the failure of a connection as an uncaught error, which
  // stops the whole process. The pool only listens to the connections that wait in it: a transaction
  // between two statements, or one that is starting, needs this one.
  pool.on("connect", (client) => {
    let isLost = false;
    const lose = (error: Error) => {
      if (isLost) {
        return;
      }
      isLost = true;
      onError(error);
      setTimeout(() => {
        giveBack(client);
      }, releaseDelayMs).unref();
    };
    client.on("error", lose);
    // node-postgres reports a statement without an answer to its caller only, and keeps the connection.
    const query = client.query.bind(client);
    Reflect.set(client, "query", (...given: Parameters<typeof query>) => {
      const result: unknown = query(...given);
      if (result instanceof Promise) {
        result.catch((error: unknown) => {
          if (error instanceof Error && error.message === noAnswer) {
            lose(error);
          }
        });
      }
      return result;
    });
  });
  // Already reported by the listener of its connection.
  pool.on("error", () => {});
  return {
    db: drizzle({ client: pool, schema }),
    close: () => pool.end(),
  };
}

// The classes of errors by which PostgreSQL refuses a value itself: a character or a number it cannot
// hold (22), or a value beyond its limits, such as too long for an index (54).
const refusedDataCode = /^(?:22|54)/;

// Whether the database refused what was written, so trying again would fail the same way.
export function isRefusedData(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if ("code" in cause && typeof cause.code === "string" && refusedDataCode.test(cause.code)) {
      return true;
    }
  }
  return false;
}

// Whether the database answers, for the readiness checks of the servers. The reason why it does not,
// such as a wrong password, is given apart.
export async function pingDatabase(
  db: Database,
  onFailure?: (error: unknown) => void,
): Promise<boolean> {
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch (error) {
    onFailure?.(error);
    return false;
  }
}
