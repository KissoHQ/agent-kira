import { once } from "node:events";
import { connect, createServer } from "node:net";

import { sql } from "drizzle-orm";
import { afterEach, describe, expect, inject, it } from "vitest";

import { useTestDatabase } from "../../test/database.ts";
import { connectDatabase, type DatabaseConnection, pingDatabase } from "./client.ts";

const getDatabase = useTestDatabase();

let connection: DatabaseConnection | undefined;

afterEach(async () => {
  await connection?.close();
  connection = undefined;
});

async function backendPid(current: DatabaseConnection): Promise<number> {
  const result = await current.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  const pid = result.rows[0]?.pid;
  if (pid === undefined) {
    throw new Error("No backend pid");
  }
  return pid;
}

// Connections of a pool of node-postgres, by default.
const poolSize = 10;

// A way to the database that loses the connection when a statement goes through it, or that no longer
// answers on it.
async function networkLosing(statement: string, isSilent = false) {
  const database = new URL(inject("testAppDatabaseUrl"));
  const server = createServer((client) => {
    const upstream = connect(Number(database.port || 5432), database.hostname);
    client.on("data", (data) => {
      if (data.includes(statement) && isSilent) {
        upstream.pause();
      } else if (data.includes(statement)) {
        client.destroy();
        upstream.destroy();
      } else {
        upstream.write(data);
      }
    });
    upstream.on("data", (data) => client.write(data));
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("error", () => {});
    upstream.on("error", () => {});
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The network has no port");
  }
  const url = new URL(database);
  url.host = `127.0.0.1:${address.port}`;
  return { url: url.href, close: () => server.close() };
}

describe("connectDatabase", () => {
  it("reports a connection that the database closes, and keeps working with a new one", async () => {
    const errors: Error[] = [];
    connection = connectDatabase(inject("testAppDatabaseUrl"), {
      onError: (error) => errors.push(error),
    });
    const pid = await backendPid(connection);

    // What a restart of the database does to a connection waiting in the pool.
    await getDatabase().execute(sql`select pg_terminate_backend(${pid})`);
    await expect.poll(() => errors.length).toBe(1);

    expect(await backendPid(connection)).not.toBe(pid);
  });

  it("survives the loss of a connection in the middle of a transaction", async () => {
    const errors: Error[] = [];
    const current = connectDatabase(inject("testAppDatabaseUrl"), {
      onError: (error) => errors.push(error),
    });
    connection = current;

    const transaction = current.db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await getDatabase().execute(sql`select pg_terminate_backend(${rows[0]?.pid})`);
      // Between two statements, nobody but the listener of the connection hears that it is lost.
      await expect.poll(() => errors.length).toBe(1);
      await tx.execute(sql`select 1`);
    });

    await expect(transaction).rejects.toThrow("Failed query: rollback");
    expect(await pingDatabase(current.db)).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it("gives back the connections of the transactions that could not even start", async () => {
    const errors: Error[] = [];
    const network = await networkLosing("begin");
    connection = connectDatabase(network.url, { onError: (error) => errors.push(error) });
    const { db } = connection;

    try {
      // As many as the pool holds: one place lost for each would leave none.
      const transactions = await Promise.allSettled(
        Array.from({ length: poolSize }, () => db.transaction(async () => {})),
      );
      expect(transactions.map(({ status }) => status)).toEqual(
        Array.from({ length: poolSize }, () => "rejected"),
      );
      expect(errors).toHaveLength(poolSize);
      expect(await pingDatabase(db)).toBe(true);
    } finally {
      await connection.close();
      connection = undefined;
      network.close();
    }
  }, 15_000);

  it("gives back the connections of the transactions whose start got no answer", async () => {
    const errors: Error[] = [];
    const network = await networkLosing("begin", true);
    connection = connectDatabase(network.url, {
      onError: (error) => errors.push(error),
      statementTimeoutMs: 100,
    });
    const { db } = connection;

    try {
      const transactions = await Promise.allSettled(
        Array.from({ length: poolSize }, () => db.transaction(async () => {})),
      );
      expect(transactions.map(({ status }) => status)).toEqual(
        Array.from({ length: poolSize }, () => "rejected"),
      );
      expect(errors.map(({ message }) => message)).toEqual(
        Array.from({ length: poolSize }, () => "Query read timeout"),
      );
      expect(await pingDatabase(db)).toBe(true);
    } finally {
      await connection.close();
      connection = undefined;
      network.close();
    }
  }, 20_000);

  it("stops a statement that runs longer than the limit", async () => {
    connection = connectDatabase(inject("testAppDatabaseUrl"), { statementTimeoutMs: 100 });

    // 57014: query_canceled, the code PostgreSQL gives to a statement stopped by the timeout.
    await expect(connection.db.execute(sql`select pg_sleep(1)`)).rejects.toMatchObject({
      cause: { code: "57014", message: expect.stringContaining("statement timeout") },
    });
  });

  it("lets a statement run without limit when asked, as a migration needs", async () => {
    connection = connectDatabase(inject("testAppDatabaseUrl"), { statementTimeoutMs: 0 });

    const result = await connection.db.execute<{ timeout: string }>(
      sql`select current_setting('statement_timeout') as timeout`,
    );
    expect(result.rows[0]?.timeout).toBe("0");
  });

  it("limits statements and open transactions by default", async () => {
    connection = connectDatabase(inject("testAppDatabaseUrl"));

    const result = await connection.db.execute<{ statement: string; idle: string }>(
      sql`select current_setting('statement_timeout') as statement,
        current_setting('idle_in_transaction_session_timeout') as idle`,
    );
    expect(result.rows[0]).toEqual({ statement: "30s", idle: "1min" });
  });

  it("tells whether the database answers", async () => {
    connection = connectDatabase(inject("testAppDatabaseUrl"));
    const down = connectDatabase("postgresql://nobody:none@127.0.0.1:1/none", {
      onError: () => undefined,
    });

    expect(await pingDatabase(connection.db)).toBe(true);
    const failures: unknown[] = [];
    expect(await pingDatabase(down.db, (error) => failures.push(error))).toBe(false);
    expect(failures).toHaveLength(1);
    await down.close();
  });
});
