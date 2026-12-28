import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rmdir, unlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";
import { z } from "zod";

import { useTestDatabase } from "../test/database.ts";
import { bruno, storeMessage } from "../test/fixtures.ts";
import { staffAccount } from "../test/staff-account.ts";
import {
  attachments,
  contacts,
  embeddingDimensions,
  knowledgeArticles,
  messages,
  projects,
  staffAccounts,
} from "../src/db/schema.ts";
import { seedDatabase } from "../src/db/seed.ts";
import { authenticateStaff } from "../src/staff/accounts.ts";

// Runs each command as a person does, in a process of its own: its options, its settings, its exit
// code and what it says are part of it.

const getDatabase = useTestDatabase();

// Each test starts several processes, one after the other.
vi.setConfig({ testTimeout: 20_000 });

interface Run {
  args?: string[];
  env?: Record<string, string>;
  // What is given on the standard input, such as a password.
  input?: string;
  // Called each time the command says something, while it runs.
  onOutput?: () => void;
}

async function run(script: string, { args = [], env = {}, input = "", onOutput }: Run = {}) {
  const command = spawn(
    process.execPath,
    [fileURLToPath(new URL(`${script}.ts`, import.meta.url)), ...args],
    {
      env: {
        DATABASE_URL: inject("testDatabaseUrl"),
        APP_DATABASE_URL: inject("testAppDatabaseUrl"),
        SERVER_DATABASE_URL: inject("testServerDatabaseUrl"),
        PURGE_DATABASE_URL: inject("testPurgeDatabaseUrl"),
        ...env,
      },
    },
  );
  const exit = once(command, "exit");
  command.stdin.end(input);
  if (onOutput !== undefined) {
    command.stdout.on("data", onOutput);
  }
  const [out, errors] = await Promise.all([text(command.stdout), text(command.stderr)]);
  const [code] = z
    .tuple([z.number()])
    .rest(z.unknown())
    .parse(await exit);
  return { code, out, errors };
}

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

describe("contact:add", () => {
  it("saves a person with their projects, and nothing when their address is wrong", async () => {
    const emma = ["--name", "Emma Petit", "--organization", "Acme", "--project", "shop"];

    const saved = await run("add-contact", { args: ["--email", "emma@acme.example", ...emma] });
    const refused = await run("add-contact", { args: ["--email", "emma", ...emma] });
    const unknown = await run("add-contact", {
      args: ["--email", "zoe@acme.example", "--name", "Zoé", "--project", "NOPE"],
    });

    expect(saved).toMatchObject({
      code: 0,
      out: "Contact emma@acme.example saved, projects: SHOP.\n",
    });
    expect(refused).toMatchObject({ code: 1, errors: expect.stringContaining("Invalid contact") });
    expect(unknown).toMatchObject({ code: 1, errors: expect.stringContaining("NOPE") });
    const saves = await getDatabase()
      .select({ name: contacts.name })
      .from(contacts)
      .where(eq(contacts.email, "emma@acme.example"));
    expect(saves).toEqual([{ name: "Emma Petit" }]);
  });
});

describe("staff:add", () => {
  const dana = ["--email", "dana@team.example", "--name", "Dana Support"];
  const password = "a-long-password-for-dana";

  it("creates the first administrator with the password given, which it never shows", async () => {
    const saved = await run("add-staff", {
      args: [...dana, "--role", "admin"],
      input: `${password}\n`,
    });

    expect(saved).toMatchObject({ code: 0, out: "Account of dana@team.example saved.\n" });
    expect(saved.out + saved.errors).not.toContain(password);
    expect(await authenticateStaff(getDatabase(), "dana@team.example", password)).toBeDefined();
  });

  it("refuses a short password, and to leave the team without an administrator", async () => {
    const short = await run("add-staff", { args: dana, input: "short\n" });
    await staffAccount(getDatabase(), {
      email: "dana@team.example",
      name: "Dana Support",
      role: "ADMIN",
      password,
    });
    const last = await run("add-staff", {
      args: [...dana, "--role", "member"],
      input: `${password}\n`,
    });

    expect(short).toMatchObject({ code: 1, errors: expect.stringContaining("Invalid account") });
    expect(last).toMatchObject({
      code: 1,
      errors: expect.stringContaining("only administrator"),
    });
    const roles = await getDatabase().select({ role: staffAccounts.role }).from(staffAccounts);
    expect(roles).toEqual([{ role: "ADMIN" }]);
  });
});

const articlesInPlace = () =>
  getDatabase()
    .select({
      source: knowledgeArticles.source,
      title: knowledgeArticles.title,
      body: knowledgeArticles.body,
    })
    .from(knowledgeArticles);

describe("kb:import and kb:remove", () => {
  it("imports the articles of a folder, lists them, and removes one by its source", async () => {
    // Stands for Ollama: a vector for each text.
    const model = createServer((request, response) => {
      const answer = async () => {
        const { input } = z
          .object({ input: z.array(z.string()) })
          .parse(JSON.parse(await text(request)));
        const vector = Array.from({ length: embeddingDimensions }, () => 1);
        response.end(JSON.stringify({ embeddings: input.map(() => vector) }));
      };
      void answer();
    });
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const { port } = z.object({ port: z.number() }).parse(model.address());
    const env = {
      OLLAMA_BASE_URL: `http://127.0.0.1:${port}/api`,
      OLLAMA_EMBEDDING_MODEL: "test-embedding",
    };
    const folder = await mkdtemp(join(tmpdir(), "help-"));
    await mkdir(join(folder, "portal"));
    await writeFile(
      join(folder, "portal", "factures.md"),
      "# Retrouver une facture\n\nOuvrez Compte, puis Factures.",
    );
    try {
      const imported = await run("import-knowledge", { args: [folder], env });
      expect(imported).toMatchObject({
        code: 0,
        errors: "",
        out: expect.stringContaining("1 articles saved with test-embedding."),
      });
      expect(await articlesInPlace()).toEqual([
        {
          source: "PORTAL/factures.md",
          title: "Retrouver une facture",
          body: "Ouvrez Compte, puis Factures.",
        },
      ]);
      expect(await run("import-knowledge", { env })).toMatchObject({ code: 1 });

      expect((await run("remove-knowledge")).out).toContain(
        "PORTAL  PORTAL/factures.md  Retrouver une facture",
      );
      expect(await run("remove-knowledge", { args: ["PORTAL/other.md"] })).toMatchObject({
        code: 1,
        errors: "No article comes from PORTAL/other.md\n",
      });
      expect(await articlesInPlace()).toHaveLength(1);
      expect(await run("remove-knowledge", { args: ["PORTAL/factures.md"] })).toMatchObject({
        code: 0,
        out: "Removed PORTAL/factures.md\n",
      });
      expect(await articlesInPlace()).toEqual([]);
    } finally {
      model.close();
    }
  });
});

// A message of Bruno with its file.
async function messageWithFile(folder: string): Promise<string> {
  const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Ma capture" });
  const storageRef = randomUUID();
  await writeFile(join(folder, storageRef), "image");
  await getDatabase().insert(attachments).values({
    messageId,
    filename: "capture.png",
    contentType: "image/png",
    sizeBytes: 5,
    storageRef,
  });
  return messageId;
}

const textOf = async (messageId: string) => {
  const rows = await getDatabase()
    .select({ text: messages.bodyText })
    .from(messages)
    .where(eq(messages.id, messageId));
  return rows[0]?.text;
};

describe("contact:erase", () => {
  it("only shows what it would erase, then erases it with its files once confirmed", async () => {
    const folder = await mkdtemp(join(tmpdir(), "files-"));
    const messageId = await messageWithFile(folder);
    const env = { ATTACHMENTS_DIR: folder };

    const shown = await run("erase-contact", { args: ["--email", bruno], env });
    expect(shown).toMatchObject({ code: 0, out: expect.stringContaining("Messages written: 1") });
    expect(shown.out).toContain("Nothing was erased.");
    expect(await textOf(messageId)).toBe("Ma capture");
    expect(await readdir(folder)).toHaveLength(1);

    const erased = await run("erase-contact", { args: ["--email", bruno, "--confirm"], env });
    expect(erased).toMatchObject({ code: 0, out: expect.stringContaining("Erased.") });
    expect(await textOf(messageId)).not.toContain("capture");
    expect(await readdir(folder)).toEqual([]);
  });

  it("fails and names the files when it does not know their folder, or the person", async () => {
    const folder = await mkdtemp(join(tmpdir(), "files-"));
    await messageWithFile(folder);
    const [file] = await readdir(folder);

    const nobody = await run("erase-contact", { args: ["--confirm"] });
    const erased = await run("erase-contact", { args: ["--email", bruno, "--confirm"] });

    expect(nobody).toMatchObject({ code: 1, errors: expect.stringContaining("Invalid person") });
    expect(erased).toMatchObject({ code: 1, errors: expect.stringContaining(file ?? "none") });
    expect(await readdir(folder)).toEqual([file]);

    // However recent the file is.
    const purged = await run("purge", { env: { ATTACHMENTS_DIR: folder } });
    expect(purged).toMatchObject({
      code: 0,
      out: expect.stringContaining("Files deleted: 1 (1 old"),
    });
    expect(await readdir(folder)).toEqual([]);
  });
});

describe("db:purge", () => {
  it("deletes an old file that no message refers to, and keeps the others", async () => {
    const folder = await mkdtemp(join(tmpdir(), "files-"));
    await messageWithFile(folder);
    const [kept] = await readdir(folder);
    const orphan = join(folder, randomUUID());
    await writeFile(orphan, "image");
    const lastMonth = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(orphan, lastMonth, lastMonth);

    const purged = await run("purge", { env: { ATTACHMENTS_DIR: folder } });

    expect(purged).toMatchObject({
      code: 0,
      out: expect.stringContaining("Files deleted: 1 (0 old, 1 orphan)"),
    });
    expect(await readdir(folder)).toEqual([kept]);
  });

  it("tries again a file that could not be deleted, even a recent one", async () => {
    const folder = await mkdtemp(join(tmpdir(), "files-"));
    const env = { ATTACHMENTS_DIR: folder };
    await messageWithFile(folder);
    const [name = ""] = await readdir(folder);
    // A folder in its place cannot be deleted as a file.
    await unlink(join(folder, name));
    await mkdir(join(folder, name));
    // Old enough to be taken for a file that no message refers to.
    const lastMonth = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await utimes(join(folder, name), lastMonth, lastMonth);

    const erased = await run("erase-contact", { args: ["--email", bruno, "--confirm"], env });
    const failed = await run("purge", { env });
    await rmdir(join(folder, name));
    await writeFile(join(folder, name), "image");
    const purged = await run("purge", { env });

    expect(erased).toMatchObject({ code: 1, errors: expect.stringContaining(name) });
    expect(failed).toMatchObject({ code: 1, errors: expect.stringContaining(name) });
    // Named once.
    expect(failed.errors.split("\n").filter((line) => line.includes(name))).toHaveLength(1);
    expect(purged).toMatchObject({
      code: 0,
      out: expect.stringContaining("Files deleted: 1 (1 old"),
    });
    expect(await readdir(folder)).toEqual([]);
  });

  it.each([
    ["a retention that is not a number of days", { ATTACHMENT_RETENTION_DAYS: "0" }],
    ["a folder that depends on where it runs", { ATTACHMENTS_DIR: "files" }],
  ])("refuses %s", async (_, env) => {
    expect(await run("purge", { env })).toMatchObject({ code: 1, out: "" });
  });
});

describe("db:migrate and db:seed", () => {
  // As a deployment during the daily copy of the database: it waits for the end of it, and says so.
  it("waits for a backup, then ends well", { timeout: 60_000 }, async () => {
    const { promise: backupEnd, resolve: endBackup } = Promise.withResolvers<void>();
    const { promise: backupStart, resolve: startBackup } = Promise.withResolvers<void>();
    const backup = getDatabase().transaction(async (tx) => {
      await tx.execute(sql`lock table drizzle.__drizzle_migrations in access exclusive mode`);
      startBackup();
      await backupEnd;
    });
    await backupStart;

    const migrated = await run("migrate", { onOutput: endBackup }).finally(endBackup);
    await backup;

    expect(migrated).toMatchObject({ code: 0, errors: "" });
    expect(migrated.out).toMatch(/^The database is in use.*\n.*applied and the roles/);
  });

  it("can be run again on a database in use, and change nothing of it", async () => {
    const before = await getDatabase().select({ id: projects.id }).from(projects);

    const migrated = await run("migrate");
    const seeded = await run("seed");

    expect(migrated).toMatchObject({
      code: 0,
      out: expect.stringContaining("Database migrations applied"),
    });
    expect(seeded).toMatchObject({ code: 0, out: "Demo data inserted.\n" });
    expect(await getDatabase().select({ id: projects.id }).from(projects)).toEqual(before);
  });
});
