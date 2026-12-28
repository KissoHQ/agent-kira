import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { alice, bruno, chloeSlackId, storeMessage } from "../../test/fixtures.ts";
import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { contacts, messages, projectChannels, projects } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { describeContact, describeProject } from "./queries.ts";
import {
  dedicatedAddresses,
  prepareTurn,
  projectsByAddress,
  recognizeSender,
  type Trust,
} from "./turn.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

beforeEach(async () => {
  await seedDatabase(getDatabase());
});

async function turnFor(
  message: Parameters<typeof storeMessage>[1],
  trust: Trust = "VERIFIED",
  channelAddress: string | null = null,
) {
  const messageId = await storeMessage(getDatabase(), message);
  return prepareTurn(getAppDatabase(), { messageId, trust, channelAddress });
}

// The same, for a message known to need an answer, with the rights of the server.
async function recognized(
  messageId: string,
  trust: Trust = "VERIFIED",
  site: string | null = null,
) {
  const db = getServerDatabase();
  const input = { messageId, trust, channelAddress: site };
  return recognizeSender(db, await prepareTurn(db, input), input);
}

async function authorOf(messageId: string) {
  const [row] = await getDatabase()
    .select({ author: messages.authorContactId })
    .from(messages)
    .where(eq(messages.id, messageId));
  return row?.author;
}

describe("dedicatedAddresses", () => {
  it("gives the addresses of the projects on one channel", async () => {
    await getDatabase().delete(projectChannels);
    const [project] = await getDatabase().select({ id: projects.id }).from(projects).limit(1);
    const projectId = project?.id ?? "";
    await getDatabase()
      .insert(projectChannels)
      .values([
        { projectId, channel: "EMAIL", externalId: "crm@initech.example" },
        { projectId, channel: "SLACK", externalId: "C0CRM" },
      ]);

    expect(await dedicatedAddresses(getAppDatabase(), "EMAIL")).toEqual(["crm@initech.example"]);
    expect(await projectsByAddress(getAppDatabase(), "EMAIL")).toEqual(
      new Map([["crm@initech.example", projectId]]),
    );

    await getDatabase()
      .update(projects)
      .set({ archivedAt: new Date() })
      .where(eq(projects.id, projectId));
    expect(await dedicatedAddresses(getAppDatabase(), "EMAIL")).toEqual(["crm@initech.example"]);
    expect(await projectsByAddress(getAppDatabase(), "EMAIL")).toEqual(new Map());
  });
});

describe("prepareTurn: who the agent acts for", () => {
  it("acts for a verified contact, with their projects", async () => {
    const turn = await turnFor({ channel: "SLACK", sender: chloeSlackId, bodyText: "Bonjour" });

    expect(turn.actor.kind).toBe("contact");
    const contact = await describeContact(getAppDatabase(), turn);
    expect(contact).toMatchObject({
      status: "known",
      name: "Chloé Durand",
      organization: "Initech",
    });
    expect(contact.status === "known" && contact.projects.map((p) => p.key)).toEqual([
      "CRM",
      "PORTAL",
      "SHOP",
    ]);
  });

  it("gives no rights to a known address that the channel could not verify", async () => {
    const turn = await turnFor({ sender: alice, bodyText: "Bonjour" }, "UNVERIFIED");

    expect(turn.actor).toEqual({ kind: "anonymous" });
    expect(await describeContact(getAppDatabase(), turn)).toEqual({ status: "unverified" });
  });

  it("gives no rights to a contact who was disabled, such as a person who left the client", async () => {
    await getDatabase()
      .update(contacts)
      .set({ disabledAt: new Date() })
      .where(eq(contacts.email, alice));

    const turn = await turnFor({ sender: alice, bodyText: "Bonjour" });

    expect(turn.actor).toEqual({ kind: "anonymous" });
  });

  it("leaves out the archived projects of a contact", async () => {
    await getDatabase()
      .update(projects)
      .set({ archivedAt: new Date() })
      .where(eq(projects.key, "CRM"));

    const turn = await turnFor({ sender: alice, bodyText: "Le panier se vide." });

    expect(await describeProject(getAppDatabase(), turn)).toMatchObject({
      status: "identified",
      project: { key: "SHOP" },
      source: "CONTACT",
    });
  });

  it("adds a verified sender at their first message, once, with no project", async () => {
    const paul = "Paul@Unknown.example";
    const ids = [
      await storeMessage(getDatabase(), { sender: paul, bodyText: "Bonjour" }),
      await storeMessage(getDatabase(), { sender: paul, bodyText: "Encore moi" }),
    ];
    const turns = await Promise.all(ids.map((messageId) => recognized(messageId)));

    const added = await getDatabase()
      .select()
      .from(contacts)
      .where(eq(contacts.email, paul.toLowerCase()));
    expect(added).toMatchObject([{ selfRegistered: true, name: null, organizationId: null }]);
    const actor = { kind: "contact", contactId: added[0]?.id, projectIds: [], reach: "OWN" };
    expect(turns.map((turn) => turn.actor)).toEqual([actor, actor]);
  });

  it("adds a member of the Slack workspace by their Slack ID", async () => {
    const message = { channel: "SLACK", sender: "U0PAUL", bodyText: "Bonjour" } as const;
    const turn = await recognized(await storeMessage(getDatabase(), message));

    const [added] = await getDatabase()
      .select()
      .from(contacts)
      .where(eq(contacts.slackUserId, "U0PAUL"));
    expect(added).toMatchObject({ selfRegistered: true, email: null });
    expect(turn.actor).toMatchObject({ kind: "contact", contactId: added?.id, projectIds: [] });
  });

  it("adds nobody whose channel proved nothing, or whose message is only read", async () => {
    const before = await getDatabase().$count(contacts);
    const message = { sender: "paul@unknown.example", bodyText: "Bonjour" };

    const turns = [
      await recognized(await storeMessage(getDatabase(), message), "UNVERIFIED"),
      await turnFor(message),
    ];
    expect(turns.map((turn) => turn.actor)).toEqual([{ kind: "anonymous" }, { kind: "anonymous" }]);
    expect(await getDatabase().$count(contacts)).toBe(before);
  });

  it("adds neither a disabled contact again, nor a person erased meanwhile", async () => {
    await getDatabase()
      .update(contacts)
      .set({ disabledAt: new Date() })
      .where(eq(contacts.email, alice));
    const before = await getDatabase().$count(contacts);
    const disabled = await storeMessage(getDatabase(), { sender: alice, bodyText: "Bonjour" });
    const erased = await storeMessage(getDatabase(), { sender: "erased", bodyText: "" });
    await getDatabase()
      .update(messages)
      .set({ handledAt: new Date() })
      .where(eq(messages.id, erased));

    expect((await recognized(disabled)).actor).toEqual({ kind: "anonymous" });
    expect((await recognized(erased)).actor).toEqual({ kind: "anonymous" });
    expect(await getDatabase().$count(contacts)).toBe(before);
  });

  it("gives a person the agent added the project of the site they write from, and no other", async () => {
    const message = { channel: "WIDGET", sender: "paul@unknown.example", bodyText: "Hi" } as const;
    const [portal] = await getDatabase()
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.key, "PORTAL"));

    const turn = await recognized(await storeMessage(getDatabase(), message), "VERIFIED", "PORTAL");
    expect(turn.actor).toMatchObject({ projectIds: [portal?.id], reach: "OWN_ON_SITE" });

    await getDatabase().update(projects).set({ archivedAt: new Date() });
    const archived = await turnFor(message, "VERIFIED", "PORTAL");
    expect(archived.actor).toMatchObject({ projectIds: [] });
  });

  it("records a verified contact as the author of the message, and nobody else", async () => {
    const verified = await turnFor({ sender: bruno, bodyText: "Bonjour" });
    const forged = await turnFor({ sender: alice, bodyText: "Bonjour" }, "UNVERIFIED");

    expect(await authorOf(verified.messageId)).toBe(
      verified.actor.kind === "contact" ? verified.actor.contactId : "missing",
    );
    expect(await authorOf(forged.messageId)).toBeNull();
  });

  it("matches the email address whatever its case", async () => {
    const turn = await turnFor({ sender: "Bruno.Leroy@Globex.example", bodyText: "Bonjour" });

    expect(turn.actor.kind).toBe("contact");
  });
});

describe("prepareTurn: which project the message is about", () => {
  it("uses the only project of the contact", async () => {
    const turn = await turnFor({ sender: bruno, bodyText: "Le portail est lent." });

    expect(await describeProject(getAppDatabase(), turn)).toMatchObject({
      status: "identified",
      project: { key: "PORTAL" },
      source: "CONTACT",
    });
  });

  it("does not choose between the projects of a contact working on several", async () => {
    const turn = await turnFor({ sender: alice, bodyText: "Le bouton de validation est cassé." });

    const project = await describeProject(getAppDatabase(), turn);
    expect(project.status).toBe("ambiguous");
    expect(project.status === "ambiguous" && project.candidates.map((p) => p.key)).toEqual([
      "CRM",
      "SHOP",
    ]);
  });

  it("uses a project key written in the message, whatever its case", async () => {
    const turn = await turnFor({ sender: alice, bodyText: "Sur le shop, le panier se vide." });

    expect(await describeProject(getAppDatabase(), turn)).toMatchObject({
      status: "identified",
      project: { key: "SHOP" },
      source: "MENTION",
    });
  });

  it("ignores the key of a project the contact does not work on", async () => {
    const turn = await turnFor({ sender: alice, bodyText: "Comme sur PORTAL, la page plante." });

    expect((await describeProject(getAppDatabase(), turn)).status).toBe("ambiguous");
  });

  it("uses a channel dedicated to a project before anything else", async () => {
    const turn = await turnFor(
      { channel: "SLACK", sender: chloeSlackId, bodyText: "Le CRM est lent." },
      "VERIFIED",
      "C000000SHOP",
    );

    expect(await describeProject(getAppDatabase(), turn)).toMatchObject({
      status: "identified",
      project: { key: "SHOP" },
      source: "CHANNEL",
    });
  });

  it("ignores the channel of an archived project", async () => {
    await getDatabase()
      .update(projects)
      .set({ archivedAt: new Date() })
      .where(eq(projects.key, "SHOP"));

    const turn = await turnFor(
      { channel: "SLACK", sender: chloeSlackId, bodyText: "Problème" },
      "VERIFIED",
      "C000000SHOP",
    );

    expect((await describeProject(getAppDatabase(), turn)).status).not.toBe("identified");
  });

  it("identifies the project of an unverified sender only from a dedicated channel", async () => {
    const dedicated = await turnFor(
      { sender: "someone@unknown.example", bodyText: "Problème" },
      "UNVERIFIED",
      "Portal-Support@initech.example",
    );
    const other = await turnFor({ sender: alice, bodyText: "Problème sur SHOP" }, "UNVERIFIED");

    expect(await describeProject(getAppDatabase(), dedicated)).toMatchObject({
      project: { key: "PORTAL" },
    });
    expect(await describeProject(getAppDatabase(), other)).toEqual({ status: "unknown" });
  });
});
