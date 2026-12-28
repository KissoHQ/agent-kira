import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { alice, bruno } from "../../test/fixtures.ts";
import { contacts, projects } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { canVouchFor, isContactEmail, worksOnProjectByEmail } from "./membership.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

describe("worksOnProjectByEmail", () => {
  it("is true for a contact of the project, whatever the case of the email and key", async () => {
    expect(await worksOnProjectByEmail(getAppDatabase(), bruno.toUpperCase(), "portal")).toBe(true);
  });

  it("is false for a disabled contact or an archived project", async () => {
    await getDatabase()
      .update(contacts)
      .set({ disabledAt: new Date() })
      .where(eq(contacts.email, bruno));
    expect(await worksOnProjectByEmail(getAppDatabase(), bruno, "PORTAL")).toBe(false);

    await getDatabase().update(contacts).set({ disabledAt: null });
    await getDatabase()
      .update(projects)
      .set({ archivedAt: new Date() })
      .where(eq(projects.key, "PORTAL"));
    expect(await worksOnProjectByEmail(getAppDatabase(), bruno, "PORTAL")).toBe(false);
  });

  it("is false for a contact of another project, an unknown person or an unknown project", async () => {
    const answers = await Promise.all([
      worksOnProjectByEmail(getAppDatabase(), alice, "PORTAL"),
      worksOnProjectByEmail(getAppDatabase(), "nobody@globex.example", "PORTAL"),
      worksOnProjectByEmail(getAppDatabase(), bruno, "NOPE"),
    ]);

    expect(answers).toEqual([false, false, false]);
  });
});

const vouches = (email: string, key = "portal") => canVouchFor(getAppDatabase(), email, key);

describe("canVouchFor", () => {
  const paul = "paul@globex.example";

  it("is true for the people of the project and those the team did not add", async () => {
    expect(await vouches(bruno)).toBe(true);
    expect(await vouches(paul)).toBe(true);

    await getDatabase().insert(contacts).values({ email: paul, selfRegistered: true });
    expect(await vouches(paul.toUpperCase())).toBe(true);
  });

  it("is false for a contact of another project, a disabled one or an archived project", async () => {
    expect(await vouches(alice)).toBe(false);
    expect(await vouches(paul, "NOPE")).toBe(false);

    await getDatabase()
      .insert(contacts)
      .values({ email: paul, selfRegistered: true, disabledAt: new Date() });
    expect(await vouches(paul)).toBe(false);

    await getDatabase().update(projects).set({ archivedAt: new Date() });
    expect(await vouches("lea@globex.example")).toBe(false);
  });
});

describe("isContactEmail", () => {
  it("does not know a person the agent added: they keep the limits of the strangers", async () => {
    const email = "paul@globex.example";
    await getDatabase().insert(contacts).values({ email, selfRegistered: true });

    expect(await isContactEmail(getAppDatabase(), email)).toBe(false);
  });

  it("knows an active contact whatever the case of the email, and nobody else", async () => {
    expect(await isContactEmail(getAppDatabase(), ` ${bruno.toUpperCase()}`)).toBe(true);
    expect(await isContactEmail(getAppDatabase(), "nobody@globex.example")).toBe(false);

    await getDatabase()
      .update(contacts)
      .set({ disabledAt: new Date() })
      .where(eq(contacts.email, bruno));
    expect(await isContactEmail(getAppDatabase(), bruno)).toBe(false);
  });
});
