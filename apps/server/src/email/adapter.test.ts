import { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";

import {
  contacts,
  attachments,
  connectDatabase,
  conversations,
  fileUnhandledMessage,
  type Database,
  listPendingReplies,
  listReviewQueue,
  listUnhandledMessages,
  markHandled,
  messages,
  prepareTurn,
  projectChannels,
  projects,
  requests,
  storeInboundMessage,
  type TurnInput,
  unclassifiedTurn,
} from "@request-agent/core";
import { seedDatabase, useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import type Mail from "nodemailer/lib/mailer";
import { afterAll, describe, expect, it } from "vitest";

import { type SigningOptions, signingCompany, useCompanyDns } from "../../test/company.ts";
import { rawEmail } from "../../test/emails.ts";
import { failingWhen } from "../../test/failing-database.ts";
import type { HandledMessage } from "../agent/handle-message.ts";
import { maxFailures } from "../lasting-failure.ts";
import { agentRates } from "../agent-quota.ts";
import {
  acknowledgementOf,
  type OutgoingEmail,
  type ReceivedEmail,
  startEmailAdapter,
} from "./adapter.ts";
import { defaultReadingLimits, parseEmail } from "./parse.ts";
import type { TrustSettings } from "./policy.ts";
import { replyRates } from "./reply-quota.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useServerTestDatabase();

const address = "agent@requests.example";
// When the receiving server got the emails of the tests, to the second as in IMAP.
const arrival = new Date(Math.floor(Date.now() / 1000) * 1000);

// A database nobody listens on, to make storing fail.
const unreachableDatabase = connectDatabase("postgresql://nobody:none@127.0.0.1:1/none");

afterAll(async () => {
  await unreachableDatabase.close();
});

// A mailbox the test fills, and a sender that records what the adapter sends.
// Every sender is verified, as with a receiving server that checked DMARC, unless a test says so.
const everySenderVerified: TrustSettings = { trustedAuthservId: undefined, trustAllSenders: true };
const acme = signingCompany("acme.example");
const dns = useCompanyDns([acme]);
const receivingServer: TrustSettings = {
  trustedAuthservId: "mx.requests.example",
  trustAllSenders: false,
  dnsServers: dns.servers,
};

// An email of Alice that both proofs verify: the result of our receiving server, and the signature.
async function signedByAcme(options: Mail.Options, signing?: SigningOptions): Promise<Uint8Array> {
  return Buffer.concat([
    Buffer.from(
      "Authentication-Results: mx.requests.example; dmarc=pass header.from=acme.example\r\n",
    ),
    await acme.sign(await rawEmail(options), signing),
  ]);
}

async function fakeMail(
  handle: (input: TurnInput) => Promise<HandledMessage>,
  db: Database = getAppDatabase(),
  trust = everySenderVerified,
  // How many times the mail server refuses an answer before taking it.
  refusals = 0,
  // What the mail server waits for before it takes an answer.
  takes: (email: OutgoingEmail) => Promise<void> = () => Promise.resolve(),
) {
  let deliver: ((mail: ReceivedEmail) => Promise<void>) | undefined;
  const seen: number[] = [];
  const sent: OutgoingEmail[] = [];
  const handled: TurnInput[] = [];
  const infos: string[] = [];
  let uid = 0;
  let refused = 0;
  const adapter = await startEmailAdapter({
    mailbox: {
      watch: (listener) => {
        deliver = listener;
        return Promise.resolve();
      },
      markSeen: (seenUid) => {
        seen.push(seenUid);
        return Promise.resolve();
      },
    },
    sender: {
      send: async (email) => {
        if (refused < refusals) {
          refused += 1;
          throw new Error("The mail server is down");
        }
        await takes(email);
        sent.push(email);
        return { messageId: `<reply-${sent.length}@requests.example>` };
      },
    },
    db,
    handle: (input) => {
      handled.push(input);
      return handle(input);
    },
    address,
    trust,
    logger: { info: (message) => infos.push(message), error: () => {} },
    // Retries come at once, so the tests do not wait.
    retryDelaysMs: [1, 1],
    unrecordedRetryDelayMs: 1,
    sendRetryDelaysMs: [1, 1],
  });

  // The mailbox gives an email it gave before under the same number.
  async function deliverSource(
    source: Uint8Array,
    isCut = false,
    more: Partial<ReceivedEmail> = {},
  ) {
    uid += more.uid === undefined ? 1 : 0;
    const mail = { uid, source, receivedAt: arrival, isCut, ...more };
    await deliver?.(mail);
    return mail.uid;
  }
  const deliverOnly = async (options: Mail.Options, isCut = false) =>
    deliverSource(await rawEmail(options), isCut);
  async function receive(options: Mail.Options) {
    const delivered = await deliverOnly(options);
    await adapter.idle();
    return delivered;
  }
  return {
    receive,
    deliverOnly,
    deliverSource,
    seen,
    sent,
    handled,
    infos,
    idle: adapter.idle,
  };
}

const answered = (reply: string | null) => () => Promise.resolve({ reply, filedBySystem: false });

const requestsOfTeam = () => listReviewQueue(getAppDatabase());

describe("startEmailAdapter", () => {
  it("stores an email, handles it, and answers in its thread", async () => {
    const mail = await fakeMail(
      answered("Votre demande est enregistrée sous la référence REQ-0001."),
    );

    const uid = await mail.receive({
      messageId: "<first@acme.example>",
      attachments: [
        { filename: "capture.png", content: Buffer.alloc(10), contentType: "image/png" },
      ],
    });

    expect(mail.seen).toEqual([uid]);
    expect(mail.handled).toEqual([
      { messageId: expect.any(String), trust: "VERIFIED", channelAddress: null },
    ]);
    expect(mail.sent).toEqual([
      {
        to: "alice.martin@acme.example",
        subject: "Re: Bouton de validation cassé [REQ-0001]",
        text: "Votre demande est enregistrée sous la référence REQ-0001.",
        inReplyTo: "<first@acme.example>",
        references: ["<first@acme.example>"],
        messageId: `<answer-${mail.handled[0]?.messageId}@requests.example>`,
      },
    ]);
    const stored = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored.map((m) => m.direction)).toEqual(["INBOUND", "OUTBOUND"]);
    expect(await getDatabase().select().from(attachments)).toHaveLength(1);
  });

  it("sends the other answers while the mail server says nothing about one", async () => {
    const silence = Promise.withResolvers<void>();
    const mail = await fakeMail(
      answered("ok"),
      getAppDatabase(),
      everySenderVerified,
      0,
      (email) => (email.inReplyTo === "<first@acme.example>" ? silence.promise : Promise.resolve()),
    );
    const answeredEmails = () => mail.sent.map(({ inReplyTo }) => inReplyTo);

    await mail.deliverOnly({ messageId: "<first@acme.example>" });
    await mail.deliverOnly({ messageId: "<second@acme.example>" });
    await expect.poll(answeredEmails).toEqual(["<second@acme.example>"]);
    silence.resolve();
    await mail.idle();

    expect(answeredEmails()).toEqual(["<second@acme.example>", "<first@acme.example>"]);
  });

  it("attaches a reply to the conversation of the email it answers", async () => {
    const mail = await fakeMail(answered("ok"));
    await mail.receive({ messageId: "<first@acme.example>" });

    // A reply to the agent's answer, from a mail client that keeps only In-Reply-To.
    await mail.receive({
      messageId: "<second@acme.example>",
      inReplyTo: "<reply-1@requests.example>",
    });

    expect(await getDatabase().select().from(conversations)).toHaveLength(1);
    expect(mail.handled).toHaveLength(2);
  });

  it("keeps a colleague of the same company in the thread, and another company out of it", async () => {
    const mail = await fakeMail(answered("ok"));
    await mail.receive({ messageId: "<first@acme.example>" });

    await mail.receive({
      from: "chloe.dupont@acme.example",
      messageId: "<colleague@acme.example>",
      references: ["<first@acme.example>"],
    });
    await mail.receive({
      from: "someone@evil.example",
      messageId: "<outsider@evil.example>",
      references: ["<first@acme.example>"],
    });

    const threads = await getDatabase()
      .select({ externalId: conversations.externalId })
      .from(conversations);
    expect(threads.map((thread) => thread.externalId).toSorted()).toEqual([
      "<first@acme.example>",
      "<outsider@evil.example>",
    ]);
  });

  it("keeps two people of a public mail service in threads of their own", async () => {
    const mail = await fakeMail(answered("ok"));
    await mail.receive({ from: "alice.martin@gmail.com", messageId: "<first@gmail.com>" });

    await mail.receive({
      from: "someone.else@gmail.com",
      messageId: "<other@gmail.com>",
      references: ["<first@gmail.com>"],
    });
    await mail.receive({
      from: "alicemartin+shop@gmail.com",
      messageId: "<again@gmail.com>",
      references: ["<first@gmail.com>"],
    });

    const threads = await getDatabase()
      .select({ externalId: conversations.externalId })
      .from(conversations);
    expect(threads.map((thread) => thread.externalId).toSorted()).toEqual([
      "<first@gmail.com>",
      "<other@gmail.com>",
    ]);
  });

  it("keeps two people of the other name of Gmail in threads of their own", async () => {
    const mail = await fakeMail(answered("ok"));
    await mail.receive({ from: "alice@googlemail.com", messageId: "<first@gmail.com>" });

    await mail.receive({
      from: "someone@googlemail.com",
      messageId: "<other@gmail.com>",
      references: ["<first@gmail.com>"],
    });

    expect(await getDatabase().select().from(conversations)).toHaveLength(2);
  });

  it("finds the address of the project among the other recipients", async () => {
    const mail = await fakeMail(answered("ok"));
    await seedDatabase(getDatabase());

    await mail.receive({
      to: "colleague@acme.example",
      cc: `portal-support@initech.example, ${address}`,
    });

    expect(mail.handled[0]?.channelAddress).toBe("portal-support@initech.example");
  });

  it("passes over the address of an archived project, and names none of several projects", async () => {
    const mail = await fakeMail(answered("ok"));
    await seedDatabase(getDatabase());
    const all = await getDatabase().select().from(projects);
    const shop = all.find(({ key }) => key === "SHOP");
    const [archived] = await getDatabase()
      .insert(projects)
      .values({
        key: "OLD",
        name: "Old portal",
        organizationId: shop?.organizationId ?? "",
        archivedAt: new Date(),
      })
      .returning();
    await getDatabase()
      .insert(projectChannels)
      .values([
        {
          projectId: shop?.id ?? "",
          channel: "EMAIL",
          externalId: "Shop-Support@initech.example",
        },
        {
          projectId: archived?.id ?? "",
          channel: "EMAIL",
          externalId: "old-portal@initech.example",
        },
      ]);

    await mail.receive({
      to: "old-portal@initech.example, shop-support@initech.example",
      cc: address,
    });
    await mail.receive({
      to: "shop-support@initech.example, portal-support@initech.example",
      cc: address,
      messageId: "<both@acme.example>",
    });

    expect(mail.handled.map(({ channelAddress }) => channelAddress)).toEqual([
      "shop-support@initech.example",
      null,
    ]);
  });

  it("uses the project of the agent's own address only for an email written to it", async () => {
    const mail = await fakeMail(answered("ok"));
    await seedDatabase(getDatabase());
    const all = await getDatabase().select().from(projects);
    await getDatabase()
      .insert(projectChannels)
      .values({
        projectId: all.find(({ key }) => key === "SHOP")?.id ?? "",
        channel: "EMAIL",
        externalId: address,
      });

    await mail.receive({ to: address });
    // Forwarded to the mailbox from an address no active project has.
    await mail.receive({ to: "alias@acme.example", messageId: "<alias@acme.example>" });
    await mail.receive({
      to: `portal-support@initech.example, ${address}`,
      messageId: "<both@acme.example>",
    });

    expect(mail.handled.map(({ channelAddress }) => channelAddress)).toEqual([address, null, null]);
  });

  it("uses an address dedicated to a project, such as a forwarded one", async () => {
    const mail = await fakeMail(answered("ok"));
    await seedDatabase(getDatabase());

    await mail.receive({ to: "Portal-Support@initech.example", cc: address });

    expect(mail.handled[0]?.channelAddress).toBe("portal-support@initech.example");
  });

  it("handles an email delivered twice only once", async () => {
    const mail = await fakeMail(answered("ok"));

    await mail.receive({ messageId: "<same@acme.example>" });
    await mail.receive({ messageId: "<same@acme.example>" });

    expect(mail.handled).toHaveLength(1);
    expect(mail.seen).toHaveLength(2);
  });

  it("keeps automatic emails without handling or answering them", async () => {
    const mail = await fakeMail(answered("ok"));

    await mail.receive({ headers: { "Auto-Submitted": "auto-replied" }, text: "Je suis absente." });
    await mail.receive({ from: "MAILER-DAEMON@acme.example", text: "Delivery failed" });

    expect(mail.handled).toHaveLength(0);
    expect(mail.sent).toHaveLength(0);
    expect(mail.infos.filter((info) => info.includes("was sent by a program"))).toHaveLength(2);
    expect(await getDatabase().select().from(messages)).toHaveLength(2);
  });

  it("never shows nor handles the link of an account that reaches its mailbox", async () => {
    const mail = await fakeMail(answered("ok"));

    // As the web interface sends it, from an address that is not the one of the agent.
    await mail.receive({
      from: "accounts@requests.example",
      headers: { "Auto-Submitted": "auto-generated" },
      text: "Pour choisir un nouveau mot de passe : https://kira.example/link/abc",
    });

    expect(mail.handled).toHaveLength(0);
    expect(mail.sent).toHaveLength(0);
    // The team sees the messages of the requests only: this one has none, now or after a restart.
    expect(await getDatabase().select().from(requests)).toHaveLength(0);
    expect(await listUnhandledMessages(getAppDatabase(), "EMAIL")).toHaveLength(0);
  });

  it("sends nothing when no answer is needed, such as for thanks", async () => {
    const mail = await fakeMail(answered(null));

    await mail.receive({ text: "Merci beaucoup !" });

    expect(mail.sent).toHaveLength(0);
  });

  it("sends only a fixed notice to a sender who is not verified, whatever the agent wrote", async () => {
    const mail = await fakeMail(
      answered("Voici le lien de réinitialisation : https://evil.example — REQ-0004."),
      undefined,
      receivingServer,
    );

    await mail.receive({ messageId: "<unverified@acme.example>" });

    expect(mail.handled[0]?.trust).toBe("UNVERIFIED");
    // The team gets the question, whose answer is not sent: its reference is given, never the one the
    // model wrote.
    expect(mail.sent.map((email) => email.text)).toEqual([acknowledgementOf("REQ-0001")]);
    expect((await requestsOfTeam()).total).toBe(1);
    expect(mail.sent[0]?.text).not.toContain("evil.example");
    expect(mail.sent[0]?.text).not.toContain("REQ-0004");
  });

  it("never sends back the subject of a sender who is not verified", async () => {
    const mail = await fakeMail(answered("Reçu."), undefined, receivingServer);

    await mail.receive({
      messageId: "<trap@acme.example>",
      subject: "Compte bloqué, réactivez-le : https://piege.example ou au 08 99 12 34 56",
    });

    expect(mail.handled[0]?.trust).toBe("UNVERIFIED");
    expect(mail.sent.map((email) => email.subject)).toEqual(["Re: Votre message [REQ-0001]"]);
  });

  it("answers a verified sender without the links of their subject, which may be passed on", async () => {
    const mail = await fakeMail(answered("Ce message ne vient pas de nous."));

    await mail.receive({
      messageId: "<passed-on@acme.example>",
      subject: "TR: Réactivez votre compte sur https://piege.example ou au 08 99 12 34 56",
    });

    expect(mail.sent.map((email) => email.subject)).toEqual([
      "Re: Réactivez votre compte sur [lien retiré] ou au [numéro retiré]",
    ]);
  });

  it("gives a sender who is not verified the reference of the request their message is filed under", async () => {
    const mail = await fakeMail(
      async (input) => {
        const turn = await unclassifiedTurn(
          getAppDatabase(),
          await prepareTurn(getAppDatabase(), input),
        );
        const filed = await fileUnhandledMessage(getAppDatabase(), turn);
        return {
          reply: `Votre demande ${filed?.reference} et aussi REQ-0999.`,
          filedBySystem: true,
        };
      },
      undefined,
      receivingServer,
    );

    await mail.receive({ messageId: "<filed@acme.example>" });

    expect(mail.sent.map((email) => email.text)).toEqual([acknowledgementOf("REQ-0001")]);
  });

  it("answers nothing to an address whose domain failed DMARC at our server", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."), undefined, receivingServer);

    await mail.receive({
      headers: {
        "Authentication-Results": "mx.requests.example; dmarc=fail header.from=acme.example",
      },
    });

    expect(mail.handled).toHaveLength(1);
    expect(mail.sent).toEqual([]);
    // The question is not lost: the team finds it.
    expect((await requestsOfTeam()).total).toBe(1);
  });

  it("answers a verified sender with the text of the agent", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."), undefined, receivingServer);

    await mail.deliverSource(await signedByAcme({ messageId: "<signed@acme.example>" }));
    await mail.idle();

    expect(mail.handled[0]?.trust).toBe("VERIFIED");
    expect(mail.sent.map((email) => email.text)).toEqual(["Votre demande REQ-0001."]);
  });

  it("checks a sender again later when the keys of their company cannot be asked", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."), undefined, receivingServer);

    dns.isDown = true;
    const uid = await mail.deliverSource(await signedByAcme({ messageId: "<later@acme.example>" }));
    dns.isDown = false;
    // Stored and read at once, so it is not lost, but not handled yet.
    expect(mail.seen).toEqual([uid]);
    expect(mail.handled).toEqual([]);
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
    expect(mail.infos.slice(1)).toEqual([
      "The sender of email 1 could not be checked: the signature of acme.example gave temperror DNS failure: ESERVFAIL",
    ]);
  });

  it("tries a third time after 5 minutes when the keys still cannot be asked", async () => {
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    const source = await signedByAcme({ messageId: "<third@acme.example>" });

    dns.isDown = true;
    dns.onQuestion = () => {
      // The DNS server works again once two checks failed.
      dns.isDown = mail.infos.filter((info) => info.includes("could not be checked")).length < 2;
    };
    try {
      await mail.deliverSource(source);
      await mail.idle();
    } finally {
      dns.isDown = false;
      dns.onQuestion = undefined;
    }

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
  });

  it("checks after a restart an email that could not be checked before", async () => {
    dns.isDown = true;
    let isStopped = true;
    // The database goes away once the email is stored, so the work on it waits for the restart.
    const stopped = await fakeMail(
      answered("not used"),
      failingWhen(getAppDatabase(), "update", () => isStopped),
      receivingServer,
    );
    await stopped.deliverSource(await signedByAcme({ messageId: "<restart@acme.example>" }));
    dns.isDown = false;
    const restarted = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    await restarted.idle();
    isStopped = false;
    await stopped.idle();

    expect(restarted.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
  });

  it("checks an email that an earlier version stored, at the time it arrived", async () => {
    const day = 24 * 60 * 60 * 1000;
    const arrivedAt = new Date(Date.now() - 20 * day);
    const source = await signedByAcme({ messageId: "<old@acme.example>" }, { signedAt: arrivedAt });
    const email = await parseEmail(source);
    await storeInboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: email.messageId,
      externalId: email.messageId,
      sender: email.from,
      subject: email.subject,
      bodyText: email.text,
      // Neither the outcome of a check nor the time it arrived: only the message says it.
      raw: {
        source: Buffer.from(source).toString("base64"),
        headers: email.headers,
        recipients: email.recipients,
      },
      sentAt: arrivedAt,
    });
    await getDatabase().update(messages).set({ receivedAt: arrivedAt });

    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
  });

  it("verifies an email sent to an address of a project, forwarded to the agent", async () => {
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    const [project] = await getDatabase()
      .insert(projects)
      .values({ key: "PORTAL", name: "Portail" })
      .returning({ id: projects.id });
    await getDatabase()
      .insert(projectChannels)
      .values({
        projectId: project?.id ?? "",
        channel: "EMAIL",
        externalId: "portal@initech.example",
      });

    for (const to of ["portal@initech.example", "eve@evil.example"]) {
      // oxlint-disable-next-line no-await-in-loop
      await mail.deliverSource(await signedByAcme({ messageId: `<${to}>`, to }));
    }
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED", "UNVERIFIED"]);
  });

  it("judges the signature at the time the mail server got the email", async () => {
    const day = 24 * 60 * 60 * 1000;
    const signedAt = new Date(Date.now() - 30 * day);
    const source = await signedByAcme(
      { messageId: "<old@acme.example>" },
      { signedAt, expiresAt: new Date(signedAt.getTime() + 7 * day) },
    );
    const receivedAt = new Date(signedAt.getTime() + day);
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);

    // The check fails at first: the next one uses the date kept with the email.
    dns.isDown = true;
    await mail.deliverSource(source, false, { receivedAt });
    dns.isDown = false;
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
  });

  it("gives an email at once to the team when the company of its sender did not sign it", async () => {
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    const header =
      "Authentication-Results: mx.requests.example; dmarc=pass header.from=acme.example\r\n";

    await mail.deliverSource(
      Buffer.concat([
        Buffer.from(header),
        await rawEmail({ messageId: "<unsigned@acme.example>", text: "Un secret" }),
      ]),
    );
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["UNVERIFIED"]);
    expect(mail.infos.slice(1)).toEqual([
      "The sender of email 1 is not verified: acme.example did not sign it",
    ]);
  });

  it("verifies the sender of an email that is too large to be read whole", async () => {
    const whole = Buffer.from(
      await signedByAcme({ messageId: "<large@acme.example>", text: "Bonjour. ".repeat(1000) }),
    );
    const cut = whole.subarray(0, 2000);
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);

    await mail.deliverSource(cut, true, { openWhole: () => Promise.resolve(Readable.from(whole)) });
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
  });

  it("gives such an email to the team when it cannot be read again from the mailbox", async () => {
    const whole = Buffer.from(
      await signedByAcme({ messageId: "<gone@acme.example>", text: "Bonjour. ".repeat(1000) }),
    );
    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);

    await mail.deliverSource(whole.subarray(0, 2000), true, {
      openWhole: () => Promise.reject(new Error("The email is gone")),
    });
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["UNVERIFIED"]);
  });

  it("gives an email to the team when its sender can never be checked", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."), undefined, receivingServer);

    dns.isDown = true;
    try {
      await mail.deliverSource(await signedByAcme({ messageId: "<never@acme.example>" }));
      await mail.idle();
    } finally {
      dns.isDown = false;
    }

    expect(mail.handled.map((input) => input.trust)).toEqual(["UNVERIFIED"]);
    expect(mail.sent.map((email) => email.text)).toEqual([acknowledgementOf("REQ-0001")]);
  });

  it("keeps the check of a sender after a restart, even when the company changed its keys", async () => {
    const first = await fakeMail(() => new Promise(() => {}), undefined, receivingServer);
    await first.deliverSource(await signedByAcme({ messageId: "<kept@acme.example>" }));

    dns.isDown = true;
    try {
      const restarted = await fakeMail(answered("Votre demande."), undefined, receivingServer);
      await restarted.idle();
      expect(restarted.handled.map((input) => input.trust)).toEqual(["VERIFIED"]);
      expect(restarted.sent.map((email) => email.text)).toEqual(["Votre demande."]);
    } finally {
      dns.isDown = false;
    }
  });

  it("sends at most one notice a day to a sender who is not verified", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."), undefined, receivingServer);

    await mail.receive({ messageId: "<one@acme.example>" });
    await mail.receive({ messageId: "<two@acme.example>" });
    await mail.receive({ messageId: "<three@acme.example>", from: "bruno.leroy@globex.example" });

    expect(mail.handled).toHaveLength(3);
    expect(mail.sent.map((email) => email.to)).toEqual([
      "alice.martin@acme.example",
      "bruno.leroy@globex.example",
    ]);
  });

  it("limits the answers to one verified address, which stops a loop with another robot", async () => {
    const mail = await fakeMail(answered("Votre demande REQ-0001."));
    // Each email is read in a process of its own.
    for (let index = 0; index <= replyRates.verified.max; index += 1) {
      // One after the other, as the mailbox delivers them.
      // oxlint-disable-next-line no-await-in-loop
      await mail.receive({ messageId: `<loop-${index}@acme.example>` });
    }

    // The company does not know Alice: beyond her share, her emails go to the team with an answer.
    expect(mail.handled).toHaveLength(agentRates.stranger.max);
    expect(mail.sent).toHaveLength(replyRates.verified.max);
  }, 30_000);

  it("sends the answer again when the mail server refuses it, and sends it once", async () => {
    const mail = await fakeMail(
      answered("Votre demande est REQ-0001."),
      undefined,
      everySenderVerified,
      2,
    );

    await mail.receive({ messageId: "<refused@acme.example>" });

    expect(mail.handled).toHaveLength(1);
    expect(mail.sent.map((email) => email.text)).toEqual(["Votre demande est REQ-0001."]);
    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
    const stored = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored.map((m) => m.direction)).toEqual(["INBOUND", "OUTBOUND"]);
  });

  it("retries a failing email, then files it for a person and gives its reference", async () => {
    const mail = await fakeMail(() => Promise.reject(new Error("Ollama is down")));

    await mail.receive({});

    expect(mail.handled).toHaveLength(3);
    expect(mail.sent.map((email) => email.text)).toEqual([
      "Votre message est enregistré sous la référence REQ-0001. Une personne de l'équipe va le traiter.",
    ]);
  });

  it("handles at startup the emails stored before a restart, without reading them again", async () => {
    await seedDatabase(getDatabase());
    const first = await fakeMail(() => new Promise(() => {}));
    await first.deliverOnly({
      messageId: "<pending@acme.example>",
      to: ["portal-support@initech.example", address],
      subject: "Panier",
      references: ["<root@acme.example>", "<last@acme.example>"],
    });
    // An email that could no longer be read, such as after stricter limits, is still handled.
    const [stored] = await getDatabase().select().from(messages);
    await getDatabase()
      .update(messages)
      .set({ raw: { ...Object(stored?.raw), source: "not an email" } });

    const restarted = await fakeMail(answered("ok"));
    await restarted.idle();

    expect(restarted.handled).toEqual([
      {
        messageId: expect.any(String),
        trust: "VERIFIED",
        channelAddress: "portal-support@initech.example",
      },
    ]);
    expect(restarted.sent).toEqual([
      {
        to: "alice.martin@acme.example",
        subject: "Re: Panier",
        text: "ok",
        inReplyTo: "<pending@acme.example>",
        references: ["<root@acme.example>", "<last@acme.example>", "<pending@acme.example>"],
        messageId: `<answer-${restarted.handled[0]?.messageId}@requests.example>`,
      },
    ]);
  });

  it("loads each email waiting at startup when its turn comes, in their order", async () => {
    const first = await fakeMail(() => new Promise(() => {}));
    await first.deliverOnly({ messageId: "<one@acme.example>" });
    await first.deliverOnly({ messageId: "<two@acme.example>" });

    const restarted = await fakeMail(async () => {
      // The second one goes away while the first one is handled, as by an erasure: if it had been
      // loaded with the first one at startup, it would still be handled.
      await getDatabase().execute(
        "update messages set raw = '{}' where external_id = '<two@acme.example>'",
      );
      return { reply: "ok", filedBySystem: false };
    });
    await restarted.idle();

    expect(restarted.handled).toHaveLength(1);
    expect(restarted.sent.map((email) => email.inReplyTo)).toEqual(["<one@acme.example>"]);
    expect(await listUnhandledMessages(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("resumes the emails waiting at startup even when the database is down at their turn", async () => {
    const first = await fakeMail(() => new Promise(() => {}));
    await first.deliverOnly({ messageId: "<one@acme.example>" });
    await first.deliverOnly({ messageId: "<two@acme.example>" });
    let handledOne = false;
    let refusals = 0;
    // The database goes away after the first email, and comes back after it refused twice.
    const db = failingWhen(getAppDatabase(), "select", () => {
      const isDown = handledOne && refusals < 2;
      refusals += isDown ? 1 : 0;
      return isDown;
    });

    const restarted = await fakeMail(() => {
      handledOne = true;
      return Promise.resolve({ reply: "ok", filedBySystem: false });
    }, db);
    await restarted.idle();

    expect(refusals).toBe(2);
    expect(new Set(restarted.handled.map((input) => input.messageId)).size).toBe(2);
    expect(await listUnhandledMessages(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("sends an answer kept before a restart even when the database fails just before", async () => {
    // An answer kept for a sender who is not verified: its request is looked for before sending.
    const stored = await storeInboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "<kept@acme.example>",
      externalId: "<kept@acme.example>",
      sender: "alice.martin@acme.example",
      bodyText: "Bonjour",
      raw: {
        headers: [],
        recipients: [address],
        sender: { trust: "UNVERIFIED", forged: false },
      },
      sentAt: new Date(),
    });
    await markHandled(getAppDatabase(), stored.messageId, "not used");
    let selects = 0;
    // The lists of the waiting messages and the message are read, then the database goes away.
    const db = failingWhen(getAppDatabase(), "select", () => (selects += 1) === 4);

    const restarted = await fakeMail(answered("not used"), db, receivingServer);
    await restarted.idle();

    expect(selects).toBeGreaterThan(4);
    expect(restarted.sent.map((email) => email.text)).toEqual([acknowledgementOf(undefined)]);
    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("gives up an answer kept for an email whose original is gone", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "<gone@acme.example>",
      externalId: "<gone@acme.example>",
      sender: "alice.martin@acme.example",
      bodyText: "Bonjour",
      raw: {},
      sentAt: new Date(),
    });
    await markHandled(getAppDatabase(), stored.messageId, "Votre demande est REQ-0001.");

    const restarted = await fakeMail(answered("not used"));
    await restarted.idle();

    expect(restarted.sent).toEqual([]);
    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("says in the log when an email keeps its quoted history, without its text", async () => {
    const mail = await fakeMail(answered(null));
    const { quoteMs } = defaultReadingLimits;
    // Looking for the history in 100 KB of blank lines takes far more than 1 ms.
    defaultReadingLimits.quoteMs = 1;
    try {
      const uid = await mail.deliverSource(
        Buffer.from(
          `From: alice.martin@acme.example\r\n\r\nLe panier se vide.${"\r\n".repeat(99_000)}> Merci`,
        ),
      );
      await mail.idle();

      expect(mail.infos).toContain(`Email ${uid} keeps its quoted history: not found within 1 ms`);
      expect(mail.infos.join("\n")).not.toContain("panier");
    } finally {
      defaultReadingLimits.quoteMs = quoteMs;
    }
  });

  it("keeps with an email that only its beginning was read", async () => {
    const mail = await fakeMail(answered("ok"));

    await mail.deliverOnly({ messageId: "<cut@acme.example>" }, true);
    await mail.idle();

    const stored = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored.map((message) => message.isCut)).toEqual([true, false]);
    expect(mail.infos).toEqual([
      "Email adapter listening",
      "Email 1 is too large to be read whole: only its beginning was read",
    ]);
  });

  it("answers nobody after a restart when the mail server found that the sender is forged", async () => {
    const first = await fakeMail(() => new Promise(() => {}), undefined, receivingServer);
    await first.deliverOnly({
      headers: {
        "Authentication-Results": "mx.requests.example; dmarc=fail header.from=acme.example",
      },
    });

    const restarted = await fakeMail(answered("ok"), undefined, receivingServer);
    await restarted.idle();

    expect(restarted.handled).toMatchObject([{ trust: "UNVERIFIED" }]);
    expect(restarted.sent).toEqual([]);
    expect(await getDatabase().select().from(conversations)).toHaveLength(1);
  });

  it("sends at startup an answer that was kept but not sent before a restart", async () => {
    const stored = await storeInboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "<kept@acme.example>",
      externalId: "<kept@acme.example>",
      sender: "alice.martin@acme.example",
      bodyText: "Le bouton de validation ne fonctionne plus.",
      raw: { headers: [], recipients: [address] },
      sentAt: new Date(),
    });
    await markHandled(getAppDatabase(), stored.messageId, "Votre demande est REQ-0001.");

    const restarted = await fakeMail(answered("not used"));
    await restarted.idle();

    expect(restarted.handled).toEqual([]);
    expect(restarted.sent).toMatchObject([
      { inReplyTo: "<kept@acme.example>", text: "Votre demande est REQ-0001." },
    ]);
    expect(await listPendingReplies(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("leaves an email it could not store unread, so it is read again later", async () => {
    const mail = await fakeMail(answered("ok"), unreachableDatabase.db);

    // The failure reaches the mailbox, which then does not move past this email.
    for (let attempt = 0; attempt <= maxFailures; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(mail.receive({})).rejects.toThrow("ECONNREFUSED");
    }

    expect(mail.seen).toHaveLength(0);
  });

  it("gives to the team an email it cannot read, and does not read it again", async () => {
    const mail = await fakeMail(answered("not used"));
    // Two senders: nobody can tell which one is real.
    const source = Buffer.from(
      "From: eve@evil.example\r\nFrom: Alice <alice.martin@acme.example>\r\nSubject: =?utf-8?Q?Panier_cass=C3=A9?=\r\nDate: jeudi\r\n\r\nBonjour",
    );

    const uid = await mail.deliverSource(source);
    await mail.idle();

    expect(mail.seen).toEqual([uid]);
    // Neither the agent nor an answer: its sender is not known.
    expect(mail.handled).toEqual([]);
    expect(mail.sent).toEqual([]);
    const queue = await requestsOfTeam();
    expect(queue.items).toMatchObject([
      {
        request: { title: "E-mail illisible : Panier cassé", type: "OTHER" },
        reasons: expect.arrayContaining(["UNREADABLE", "UNVERIFIED_SENDER"]),
      },
    ]);
    const [stored] = await getDatabase().select().from(messages);
    expect(stored?.bodyText).toContain("Expéditeur indiqué, non vérifié : eve@evil.example");
    expect(stored?.raw).toMatchObject({ source: source.toString("base64") });
  });

  it("gives an unreadable email to the team once, even when it is interrupted", async () => {
    const source = Buffer.from("Subject: Sans expéditeur\r\n\r\nBonjour");
    let isDown = true;
    // The database goes away once the email is stored, so the work on it waits for the restart.
    const stopped = await fakeMail(
      answered("not used"),
      failingWhen(getAppDatabase(), "update", () => isDown),
    );
    await stopped.deliverSource(source);
    const restarted = await fakeMail(answered("not used"));
    await restarted.idle();
    isDown = false;
    await stopped.idle();
    await restarted.deliverSource(source);
    await restarted.idle();

    expect((await requestsOfTeam()).total).toBe(1);
    expect(await listUnhandledMessages(getAppDatabase(), "EMAIL")).toEqual([]);
  });

  it("gives to the team an email the database refuses, so the next ones are not stopped by it", async () => {
    let refusals = 0;
    // The first writes are refused while the database answers everything else.
    const db = failingWhen(getAppDatabase(), "transaction", () => (refusals += 1) <= maxFailures);
    const mail = await fakeMail(answered("ok"), db);
    const refused = await rawEmail({ messageId: "<refused@acme.example>", subject: "Panier" });
    const give = () => mail.deliverSource(refused, false, { uid: 7 });

    for (let attempt = 1; attempt < maxFailures; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(give()).rejects.toThrow("Connection terminated");
    }
    expect(mail.seen).toEqual([]);
    await give();
    await mail.receive({ messageId: "<next@acme.example>" });

    expect(mail.seen).toHaveLength(2);
    expect(mail.handled).toHaveLength(1);
    expect((await requestsOfTeam()).items).toMatchObject([
      { request: { title: "E-mail illisible : Panier" } },
    ]);
  });

  it("reads again later an email that no process could read, such as with too many files open", async () => {
    const mail = await fakeMail(answered("ok"));
    const spawn: unknown = Reflect.get(ChildProcess.prototype, "spawn");
    Reflect.set(ChildProcess.prototype, "spawn", function fail(this: ChildProcess) {
      process.nextTick(() => this.emit("error", new Error("spawn EMFILE")));
    });
    try {
      await expect(mail.receive({})).rejects.toThrow("spawn EMFILE");
    } finally {
      Reflect.set(ChildProcess.prototype, "spawn", spawn);
    }

    expect(mail.seen).toEqual([]);
    expect(await getDatabase().select().from(messages)).toEqual([]);
  });

  it("dates an email without a real date from its arrival in the mailbox", async () => {
    const mail = await fakeMail(answered("ok"));

    await mail.deliverSource(
      Buffer.from("From: alice.martin@acme.example\r\nDate: 32 Foo 2026\r\n\r\nBonjour"),
    );
    await mail.idle();

    const [stored] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored?.sentAt).toEqual(arrival);
  });

  it.each([
    ["Message-ID", "=?utf-8?Q?=3Cx=00y=40evil.example=3E?="],
    ["References", "=?utf-8?Q?=3Cx=00y=40evil.example=3E?="],
    ["In-Reply-To", "=?utf-8?Q?=3Cx=00y=40evil.example=3E?="],
    // Under the limit in characters, and over the one of PostgreSQL in bytes.
    [
      "Message-ID",
      `<${Array.from(randomBytes(980), (byte) => String.fromCodePoint(0x4e_00 + byte * 40)).join("")}@evil.example>`,
    ],
  ])("does not let an identifier made to be refused stop the mailbox: %s", async (name, value) => {
    const mail = await fakeMail(answered("ok"));

    await mail.deliverSource(
      Buffer.from(`From: alice.martin@acme.example\r\n${name}: ${value}\r\n\r\nBonjour`),
    );
    await mail.idle();

    expect(mail.seen).toHaveLength(1);
    expect(mail.handled).toHaveLength(1);
  });

  it("keeps an email for later, however often the database was down when it came", async () => {
    let isDown = true;
    // Neither the writes nor the check of the database answer.
    const db = failingWhen(
      failingWhen(getAppDatabase(), "transaction", () => isDown),
      "execute",
      () => isDown,
    );
    const mail = await fakeMail(answered("ok"), db);
    const source = await rawEmail({ messageId: "<later@acme.example>" });
    const give = () => mail.deliverSource(source, false, { uid: 7 });

    for (let attempt = 0; attempt <= maxFailures; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await expect(give()).rejects.toThrow("Connection terminated");
    }
    isDown = false;
    await give();
    await mail.idle();

    expect(mail.handled).toHaveLength(1);
    expect((await requestsOfTeam()).total).toBe(0);
  });

  it("sends nothing to an address found to be forged after a restart", async () => {
    await storeInboundMessage(getAppDatabase(), {
      channel: "EMAIL",
      conversationExternalId: "<forged@acme.example>",
      externalId: "<forged@acme.example>",
      sender: "alice.martin@acme.example",
      bodyText: "Bonjour",
      // Its sender could not be checked at reception.
      raw: {
        headers: [
          {
            key: "authentication-results",
            value: "mx.requests.example; dmarc=fail header.from=acme.example",
          },
        ],
        recipients: [address],
      },
      sentAt: new Date(),
    });

    const mail = await fakeMail(answered("Votre demande."), undefined, receivingServer);
    await mail.idle();

    expect(mail.handled.map((input) => input.trust)).toEqual(["UNVERIFIED"]);
    expect(mail.sent).toEqual([]);
  });

  it("never makes a contact wait for the emails of strangers", async () => {
    await getDatabase()
      .insert(contacts)
      .values({ email: "alice.martin@acme.example", name: "Alice Martin" });
    const work = Promise.withResolvers<HandledMessage>();
    const mail = await fakeMail(
      ({ trust }) => (trust === "VERIFIED" ? answered("ok")() : work.promise),
      undefined,
      receivingServer,
    );

    await mail.deliverOnly({ messageId: "<stranger@evil.example>", from: "eve@evil.example" });
    await expect.poll(() => mail.handled).toHaveLength(1);
    await mail.deliverSource(await signedByAcme({ messageId: "<alice@acme.example>" }));
    await expect.poll(() => mail.sent.map(({ to }) => to)).toEqual(["alice.martin@acme.example"]);
    work.resolve({ reply: null, filedBySystem: false });
    await mail.idle();
  });

  it("handles an email with a null character and identifiers of several kilobytes", async () => {
    const mail = await fakeMail(answered("ok"));
    // More than PostgreSQL can index, and not compressible.
    const long = `<${randomBytes(6000).toString("hex")}@acme.example>`;

    await mail.deliverSource(
      Buffer.from(
        `From: alice.martin@acme.example\r\nMessage-ID: ${long}\r\nReferences: ${long}\r\nSubject: =?utf-8?Q?a=00b?=\r\n\r\nBonjour`,
      ),
    );
    await mail.idle();

    expect(mail.handled).toHaveLength(1);
    const [stored] = await getDatabase().select().from(messages).orderBy(messages.receivedAt);
    expect(stored).toMatchObject({
      subject: "a\u{FFFD}b",
      externalId: expect.stringMatching(/^<[0-9a-f]{64}@unusual-message-id>$/),
    });
  });
});
