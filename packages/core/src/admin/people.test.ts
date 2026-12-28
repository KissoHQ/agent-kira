import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { alice, storeMessage } from "../../test/fixtures.ts";
import { contacts, messages, projects, requests } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { prepareTurn } from "../requests/turn.ts";
import { saveStaffAccount, staffAccountInput } from "../staff/accounts.ts";
import {
  contactAdminInput,
  listContactRows,
  saveContactRow,
  setContactDisabled,
} from "./people.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function projectId(key: string): Promise<string> {
  const [row] = await getDatabase().select().from(projects).where(eq(projects.key, key));
  if (row === undefined) {
    throw new Error(`No project ${key}`);
  }
  return row.id;
}

async function aliceRow() {
  const row = (await listContactRows(getAppDatabase())).find((contact) => contact.email === alice);
  if (row === undefined) {
    throw new Error("No Alice");
  }
  return row;
}

const save = (input: object) => saveContactRow(getAppDatabase(), contactAdminInput.parse(input));

describe("contacts", () => {
  it("lists the contacts with their client and projects", async () => {
    expect(await aliceRow()).toMatchObject({
      name: "Alice Martin",
      organization: "Acme",
      projectKeys: ["CRM", "SHOP"],
      disabled: false,
    });
  });

  it("creates a Slack contact, then sets exactly the projects given", async () => {
    const created = await saveContactRow(
      getAppDatabase(),
      contactAdminInput.parse({
        name: "Emma Petit",
        slackUserId: "u0emma",
        projectIds: [await projectId("SHOP"), await projectId("CRM")],
      }),
    );
    if (!created.ok) {
      throw new Error(created.error);
    }

    await saveContactRow(
      getAppDatabase(),
      contactAdminInput.parse({
        name: "Emma Petit",
        slackUserId: "U0EMMA",
        projectIds: [await projectId("SHOP")],
      }),
      created.value,
    );

    const emma = (await listContactRows(getAppDatabase())).find((row) => row.id === created.value);
    expect(emma).toMatchObject({ slackUserId: "U0EMMA", email: null, projectKeys: ["SHOP"] });
  });

  it("removes a project from a contact, who then no longer works on it", async () => {
    const before = await aliceRow();

    await saveContactRow(
      getAppDatabase(),
      contactAdminInput.parse({
        email: alice,
        name: "Alice Martin",
        organizationId: before.organizationId,
        projectIds: [await projectId("SHOP")],
      }),
      before.id,
    );

    const messageId = await storeMessage(getDatabase(), { sender: alice, bodyText: "Bonjour" });
    const turn = await prepareTurn(getAppDatabase(), {
      messageId,
      trust: "VERIFIED",
      channelAddress: null,
    });
    expect(turn.actor).toEqual({
      kind: "contact",
      contactId: before.id,
      projectIds: [await projectId("SHOP")],
      reach: "OWN",
    });
  });

  it("completes the contact the agent already added, whose requests stay theirs", async () => {
    const db = getAppDatabase();
    const [paul] = await getDatabase()
      .insert(contacts)
      .values({ slackUserId: "U0PAUL", selfRegistered: true })
      .returning({ id: contacts.id });
    const input = contactAdminInput.parse({
      email: "paul@acme.example",
      slackUserId: "U0PAUL",
      projectIds: [await projectId("SHOP")],
    });

    expect(await saveContactRow(db, input)).toEqual({ ok: true, value: paul?.id });
    expect((await listContactRows(db)).find((row) => row.id === paul?.id)).toMatchObject({
      email: "paul@acme.example",
      projectKeys: ["SHOP"],
      selfRegistered: false,
    });
    // It is now a contact like the others.
    expect(await saveContactRow(db, input)).toEqual({ ok: false, error: "IDENTITY_TAKEN" });
  });

  it("gives the requests of the contacts the agent added to the one of the person", async () => {
    const { id } = await aliceRow();
    const [slack] = await getDatabase()
      .insert(contacts)
      .values({ slackUserId: "U0ALICE", selfRegistered: true })
      .returning({ id: contacts.id });
    const messageId = await storeMessage(getDatabase(), { sender: "U0ALICE", bodyText: "Panne" });
    await getDatabase()
      .update(messages)
      .set({ authorContactId: slack?.id })
      .where(eq(messages.id, messageId));
    const updatedAt = new Date("2026-01-01T00:00:00Z");
    await getDatabase().insert(requests).values({
      type: "BUG",
      title: "Panne",
      sourceChannel: "SLACK",
      requesterContactId: slack?.id,
      updatedAt,
    });

    const input = contactAdminInput.parse({ email: alice, slackUserId: "U0ALICE" });
    expect(await saveContactRow(getAppDatabase(), input, id)).toEqual({ ok: true, value: id });

    expect(await getDatabase().select().from(requests)).toMatchObject([
      { requesterContactId: id, updatedAt },
    ]);
    expect(await getDatabase().select().from(messages)).toMatchObject([{ authorContactId: id }]);
    expect(await getDatabase().$count(contacts, eq(contacts.id, slack?.id ?? ""))).toBe(0);
  });

  it("makes one contact of the two the agent added, but takes no disabled one", async () => {
    await getDatabase()
      .insert(contacts)
      .values([
        { slackUserId: "U0PAUL", selfRegistered: true },
        { email: "paul@acme.example", selfRegistered: true },
        { email: "gone@acme.example", selfRegistered: true, disabledAt: new Date() },
      ]);

    const paul = { email: "paul@acme.example", slackUserId: "U0PAUL" };
    expect(await save(paul)).toMatchObject({ ok: true });
    expect(
      (await listContactRows(getAppDatabase())).filter((row) => row.slackUserId === "U0PAUL"),
    ).toMatchObject([{ email: "paul@acme.example", selfRegistered: false }]);
    expect(await getDatabase().$count(contacts, eq(contacts.email, paul.email))).toBe(1);
    expect(await save({ email: "gone@acme.example" })).toEqual({
      ok: false,
      error: "IDENTITY_TAKEN",
    });
  });

  it("refuses a contact without identity, an identity already used or an unknown project", async () => {
    expect(contactAdminInput.safeParse({ name: "Personne" }).success).toBe(false);
    expect(
      await saveContactRow(getAppDatabase(), contactAdminInput.parse({ email: alice })),
    ).toEqual({ ok: false, error: "IDENTITY_TAKEN" });
    expect(
      await saveContactRow(
        getAppDatabase(),
        contactAdminInput.parse({
          email: "new@acme.example",
          projectIds: ["00000000-0000-4000-8000-000000000000"],
        }),
      ),
    ).toEqual({ ok: false, error: "UNKNOWN_PROJECT" });
  });

  it("leaves the accounts of the team to the page of the team", async () => {
    const { id } = await aliceRow();
    await saveStaffAccount(
      getDatabase(),
      staffAccountInput.parse({ email: alice, name: "Alice Martin", password: "a long password!" }),
    );

    expect((await listContactRows(getAppDatabase())).map((row) => row.email)).not.toContain(alice);
    expect(
      await saveContactRow(
        getAppDatabase(),
        contactAdminInput.parse({ slackUserId: "U0ALICE" }),
        id,
      ),
    ).toEqual({ ok: false, error: "STAFF_ACCOUNT" });
    expect(await setContactDisabled(getAppDatabase(), id, true)).toEqual({
      ok: false,
      error: "STAFF_ACCOUNT",
    });
  });

  it("refuses a client that does not exist, without failing", async () => {
    expect(
      await saveContactRow(
        getAppDatabase(),
        contactAdminInput.parse({
          email: "new@acme.example",
          organizationId: "00000000-0000-4000-8000-000000000000",
        }),
      ),
    ).toEqual({ ok: false, error: "UNKNOWN_ORGANIZATION" });
  });

  it("disables and enables a contact", async () => {
    const { id } = await aliceRow();

    await setContactDisabled(getAppDatabase(), id, true);
    expect((await aliceRow()).disabled).toBe(true);
    await setContactDisabled(getAppDatabase(), id, false);
    expect((await aliceRow()).disabled).toBe(false);
    expect(
      await setContactDisabled(getAppDatabase(), "00000000-0000-4000-8000-000000000000", true),
    ).toEqual({
      ok: false,
      error: "NOT_FOUND",
    });
  });
});
