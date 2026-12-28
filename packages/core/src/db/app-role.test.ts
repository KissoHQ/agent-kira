import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  useAppTestDatabase,
  usePurgeTestDatabase,
  useServerTestDatabase,
  useTestDatabase,
} from "../../test/database.ts";
import { scramVerifier } from "./app-role.ts";
import {
  accountMailbox,
  attachments,
  channelSettings,
  channelStates,
  contacts,
  conversations,
  events,
  filesToDelete,
  messages,
  organizations,
  projectChannels,
  projectContacts,
  requestEmbeddings,
  requests,
  staffAccounts,
  staffLinks,
  staffSessions,
  widgetKeys,
  widgetSites,
} from "./schema.ts";

useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();
const getPurgeDatabase = usePurgeTestDatabase();

const permissionDenied = { cause: { code: "42501" } };

async function insertRequestWithEvent() {
  const db = getAppDatabase();
  const [request] = await db
    .insert(requests)
    .values({ type: "BUG", title: "Paiement en échec", sourceChannel: "EMAIL" })
    .returning();
  if (request === undefined) {
    throw new Error("The request was not inserted");
  }
  await db.insert(events).values({ requestId: request.id, type: "CREATED", actorType: "AGENT" });
  return request;
}

describe("application role", () => {
  it("reads, adds and updates rows", async () => {
    const db = getAppDatabase();
    const request = await insertRequestWithEvent();

    const [updated] = await db
      .update(requests)
      .set({ priority: "HIGH" })
      .where(eq(requests.id, request.id))
      .returning();

    expect(request.number).toBe(1);
    expect(updated?.priority).toBe("HIGH");
    expect(await db.select().from(events)).toHaveLength(1);
  });

  it("cannot delete rows", async () => {
    await insertRequestWithEvent();

    await expect(getAppDatabase().delete(requests)).rejects.toMatchObject(permissionDenied);
    await expect(getAppDatabase().delete(organizations)).rejects.toMatchObject(permissionDenied);
  });

  it("can remove who works on a project and which channel leads to it, which are settings", async () => {
    await expect(getAppDatabase().delete(projectContacts)).resolves.toBeDefined();
    await expect(getAppDatabase().delete(projectChannels)).resolves.toBeDefined();
  });

  it("cannot remove a contact who has a request", async () => {
    const [contact] = await getAppDatabase()
      .insert(contacts)
      .values({ email: "paul@acme.example" })
      .returning({ id: contacts.id });
    await getAppDatabase().insert(requests).values({
      type: "BUG",
      title: "Panne",
      sourceChannel: "EMAIL",
      requesterContactId: contact?.id,
    });

    await expect(getAppDatabase().delete(contacts)).rejects.toMatchObject({
      cause: { code: "23503" },
    });
  });

  it("cannot rewrite the history", async () => {
    await insertRequestWithEvent();

    await expect(getAppDatabase().update(events).set({ data: {} })).rejects.toMatchObject(
      permissionDenied,
    );
  });

  it("cannot change the schema or empty a table", async () => {
    const db = getAppDatabase();

    await expect(db.execute(sql`truncate requests cascade`)).rejects.toMatchObject(
      permissionDenied,
    );
    await expect(db.execute(sql`create table intruder (id int)`)).rejects.toMatchObject(
      permissionDenied,
    );
    await expect(
      db.execute(sql`alter table requests add column intruder int`),
    ).rejects.toMatchObject(permissionDenied);
  });
});

describe("the files to delete", () => {
  it("are listed by the web interface, which can neither read nor empty the list", async () => {
    await getAppDatabase().insert(filesToDelete).values({ storageRef: "a" });

    await expect(getAppDatabase().select().from(filesToDelete)).rejects.toMatchObject(
      permissionDenied,
    );
    await expect(getAppDatabase().delete(filesToDelete)).rejects.toMatchObject(permissionDenied);
    await expect(
      getServerDatabase().insert(filesToDelete).values({ storageRef: "b" }),
    ).rejects.toMatchObject(permissionDenied);
  });
});

describe("the settings of the channels", () => {
  it("have keys that the web interface writes and cannot read back", async () => {
    const db = getAppDatabase();
    await db
      .insert(channelSettings)
      .values({ channel: "SLACK", options: {}, sealedKeys: "sealed" });

    await expect(db.select().from(channelSettings)).rejects.toMatchObject(permissionDenied);
    await expect(db.select().from(widgetKeys)).rejects.toMatchObject(permissionDenied);
    await expect(db.delete(channelSettings)).rejects.toMatchObject(permissionDenied);
    await expect(db.delete(widgetSites)).resolves.toBeDefined();
  });

  it("are read and never changed by the server, which does not see the mailbox of the accounts", async () => {
    const db = getServerDatabase();
    const change = { options: {}, sealedKeys: null };

    expect(await db.select().from(channelSettings)).toEqual([]);
    expect(await db.select().from(widgetSites)).toEqual([]);
    expect(await db.select().from(widgetKeys)).toEqual([]);
    await expect(
      db.insert(channelSettings).values({ channel: "SLACK", ...change }),
    ).rejects.toMatchObject(permissionDenied);
    await expect(db.update(channelSettings).set(change)).rejects.toMatchObject(permissionDenied);
    await expect(db.select().from(accountMailbox)).rejects.toMatchObject(permissionDenied);
  });

  it("have a state that only the server tells", async () => {
    const now = new Date();
    const state = { channel: "SLACK", state: "ON", since: now, seenAt: now } as const;

    await expect(getAppDatabase().insert(channelStates).values(state)).rejects.toMatchObject(
      permissionDenied,
    );
    await getServerDatabase().insert(channelStates).values(state);
    expect(await getAppDatabase().select().from(channelStates)).toHaveLength(1);
  });

  it("are not seen by the purge", async () => {
    await expect(getPurgeDatabase().select().from(channelSettings)).rejects.toMatchObject(
      permissionDenied,
    );
  });
});

describe("the vectors of the requests", () => {
  it("are read and written by the server only", async () => {
    await expect(getAppDatabase().select().from(requestEmbeddings)).rejects.toMatchObject(
      permissionDenied,
    );
    expect(await getServerDatabase().select().from(requestEmbeddings)).toEqual([]);
    await expect(getServerDatabase().delete(requestEmbeddings)).rejects.toMatchObject(
      permissionDenied,
    );
  });
});

describe("role of the agent server", () => {
  it("stores a message and files a request, as the agent does", async () => {
    const db = getServerDatabase();
    const [conversation] = await db
      .insert(conversations)
      .values({ channel: "EMAIL", externalId: "<thread@acme.example>" })
      .returning();
    const [message] = await db
      .insert(messages)
      .values({
        conversationId: conversation?.id ?? "",
        channel: "EMAIL",
        externalId: "<1@acme.example>",
        direction: "INBOUND",
        sender: "alice@acme.example",
        bodyText: "Le panier se vide.",
        raw: {},
        sentAt: new Date(),
      })
      .returning();
    const [request] = await db
      .insert(requests)
      .values({ type: "BUG", title: "Panier vide", sourceChannel: "EMAIL" })
      .returning();

    await db
      .update(messages)
      .set({ requestId: request?.id, handledAt: new Date() })
      .where(eq(messages.id, message?.id ?? ""));
    expect(await db.select().from(messages)).toHaveLength(1);
  });

  it("can neither read nor write the accounts and sessions of the team", async () => {
    const db = getServerDatabase();

    await expect(db.select().from(staffAccounts)).rejects.toMatchObject(permissionDenied);
    await expect(db.select().from(staffSessions)).rejects.toMatchObject(permissionDenied);
    await expect(db.select().from(staffLinks)).rejects.toMatchObject(permissionDenied);
    await expect(
      db.insert(contacts).values({ email: "intruder@evil.example" }),
    ).rejects.toMatchObject(permissionDenied);
    await expect(db.update(contacts).set({ disabledAt: null })).rejects.toMatchObject(
      permissionDenied,
    );
    await expect(
      db.execute(
        sql`insert into contacts (email, organization_id) values ('a@evil.example', null)`,
      ),
    ).rejects.toMatchObject(permissionDenied);
  });

  it("cannot change what a message said, nor delete anything", async () => {
    const db = getServerDatabase();

    await expect(db.update(messages).set({ bodyText: "réécrit" })).rejects.toMatchObject(
      permissionDenied,
    );
    await expect(db.update(messages).set({ raw: {} })).rejects.toMatchObject(permissionDenied);
    await expect(db.delete(messages)).rejects.toMatchObject(permissionDenied);
    await expect(db.delete(projectContacts)).rejects.toMatchObject(permissionDenied);
    await expect(db.update(organizations).set({ name: "x" })).rejects.toMatchObject(
      permissionDenied,
    );
  });
});

// Its work is checked where it is done: purgeOldData, forgetOldFiles and the command db:purge run with it.
describe("role of the purge", () => {
  it.each([
    [
      "the text of a message",
      () => getPurgeDatabase().select({ c: messages.bodyText }).from(messages),
    ],
    ["its original", () => getPurgeDatabase().select({ c: messages.raw }).from(messages)],
    ["its sender", () => getPurgeDatabase().select({ c: messages.sender }).from(messages)],
    [
      "the title of a request",
      () => getPurgeDatabase().select({ c: requests.title }).from(requests),
    ],
    [
      "the name of a file",
      () => getPurgeDatabase().select({ c: attachments.filename }).from(attachments),
    ],
    [
      "the session of a person",
      () => getPurgeDatabase().select({ c: staffSessions.tokenHash }).from(staffSessions),
    ],
    [
      "the links sent to a person",
      () => getPurgeDatabase().select({ c: staffLinks.tokenHash }).from(staffLinks),
    ],
    ["the people", () => getPurgeDatabase().select().from(contacts)],
    ["the accounts of the team", () => getPurgeDatabase().select().from(staffAccounts)],
  ])("cannot read %s", async (_, read) => {
    await expect(read()).rejects.toMatchObject(permissionDenied);
  });

  it.each([
    ["delete a message", () => getPurgeDatabase().delete(messages)],
    ["delete a request", () => getPurgeDatabase().delete(requests)],
    ["delete the history", () => getPurgeDatabase().delete(events)],
    ["delete the trace of a file", () => getPurgeDatabase().delete(attachments)],
    ["empty any message", () => getPurgeDatabase().update(messages).set({ raw: {} })],
    ["close a request", () => getPurgeDatabase().update(requests).set({ status: "CLOSED" })],
  ])("cannot %s", async (_, change) => {
    await expect(change()).rejects.toMatchObject(permissionDenied);
  });

  it("is the only one, with the owner, to empty the old original messages", async () => {
    const empty = sql`select empty_message_sources(now())`;

    await expect(getPurgeDatabase().execute(empty)).resolves.toBeDefined();
    await expect(getAppDatabase().execute(empty)).rejects.toMatchObject(permissionDenied);
    await expect(getServerDatabase().execute(empty)).rejects.toMatchObject(permissionDenied);
  });
});

describe("scramVerifier", () => {
  it("gives the verifier of RFC 7677, which never contains the password", () => {
    const verifier = scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"));

    // The example exchange of RFC 7677, section 3: the stored and server keys of "pencil".
    expect(verifier).toBe(
      "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
    );
    expect(scramVerifier("pencil")).not.toContain("pencil");
  });
});
