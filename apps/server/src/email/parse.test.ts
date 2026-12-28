import { ChildProcess } from "node:child_process";

import { describe, expect, it } from "vitest";

import { rawEmail } from "../../test/emails.ts";
import { defaultReadingLimits, parseEmail, UnreadableEmailError } from "./parse.ts";

// A reader that gives the email at once, then never ends.
const endlessReader = new URL("../../test/endless-reader.ts", import.meta.url);

// An email of the largest size read, made of short lines: it takes seconds to read.
const slowEmail = new TextEncoder().encode(
  `From: alice.martin@acme.example\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\n${"--c\r\n".repeat(5_000_000)}`,
);

// An email made of parts inside each other.
function nested(levels: number): Uint8Array {
  const parts = Array.from(
    { length: levels },
    (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`,
  );
  return new TextEncoder().encode(
    `From: alice.martin@acme.example\r\n${parts.join("")}\r\nBonjour`,
  );
}

// A text whose lines may be joined when they end with a blank (RFC 3676).
const flowed = (text: string) =>
  Buffer.from(
    `From: alice.martin@acme.example\r\nContent-Type: text/plain; charset=utf-8; format=flowed\r\n\r\n${text}\r\n`,
  );

const readFlowed = async (text: string) => (await parseEmail(flowed(text))).text;

describe("parseEmail", () => {
  it("reads the sender, the recipients, the subject and the attached files", async () => {
    const email = await parseEmail(
      await rawEmail({
        cc: "Chloé <Chloe.Durand@initech.example>",
        attachments: [
          { filename: "capture.png", content: Buffer.alloc(2048, 1), contentType: "image/png" },
        ],
      }),
    );

    expect(email).toMatchObject({
      from: "alice.martin@acme.example",
      recipients: ["agent@requests.example", "chloe.durand@initech.example"],
      subject: "Bouton de validation cassé",
      text: "Le bouton de validation ne fonctionne plus.",
      inReplyTo: null,
      references: [],
      attachments: [{ filename: "capture.png", contentType: "image/png", sizeBytes: 2048 }],
    });
    expect(email.messageId).toMatch(/^<.+@.+>$/);
  });

  it("reads the thread of a reply, and keeps only what the sender just wrote", async () => {
    const email = await parseEmail(
      await rawEmail({
        subject: "Re: Bouton de validation cassé",
        text: "C'est sur le SHOP.\n\nLe mar. 28 oct. 2026 à 10:00, Request agent <agent@requests.example> a écrit :\n> Quel projet ?",
        inReplyTo: "<answer@requests.example>",
        references: ["<first@acme.example>", "<answer@requests.example>"],
      }),
    );

    expect(email).toMatchObject({
      text: "C'est sur le SHOP.",
      inReplyTo: "<answer@requests.example>",
      references: ["<first@acme.example>", "<answer@requests.example>"],
    });
    expect(email.text).not.toContain("Quel projet ?");
  });

  it("reads an email that only has an HTML version", async () => {
    const email = await parseEmail(
      await rawEmail({
        text: undefined,
        html: "<p>Le <b>panier</b> se vide &amp; le total est faux.</p><script>alert(1)</script>",
      }),
    );

    expect(email.text).toBe("Le panier se vide & le total est faux.");
  });

  it("keeps a text of the sender that only looks like a history", async () => {
    const text =
      "Voici ma réservation :\r\nDe : Paris\r\nDate : 12 mars\r\nLe prix affiché est faux.";

    expect(await readFlowed(text)).toContain("Le prix affiché est faux.");
  });

  it.each([
    "De : Paul\r\nEnvoyé : lundi 2 novembre 2026 10:00\r\nÀ : Alice\r\nObjet : Panne",
    "---------- Forwarded message ---------\r\nDe : Paul <paul@acme.example>",
    "Début du message réexpédié :\r\n\r\nDe : Paul <paul@acme.example>",
  ])("keeps what a sender passes on, marked as quoted: %s", async (header) => {
    const { text } = await parseEmail(
      await rawEmail({
        subject: "TR: Panne",
        text: `Pouvez-vous traiter ceci ?\r\n\r\n${header}\r\n\r\nLe portail est en panne.`,
      }),
    );

    expect(text).toMatch(
      /^Pouvez-vous traiter ceci \?\n\nMessage transféré, écrit par quelqu'un d'autre :\n> /,
    );
    expect(text).toContain("\n> Le portail est en panne.");
  });

  it("marks as quoted what a sender passes on without a word of their own", async () => {
    const { text } = await parseEmail(
      await rawEmail({
        subject: "Fwd: Panne",
        text: "---------- Forwarded message ---------\r\nDe : Paul <paul@acme.example>\r\n\r\nLe portail est en panne.",
      }),
    );

    expect(text).toMatch(/^Message transféré, écrit par quelqu'un d'autre :\n> -{10} Forwarded/);
    expect(text).toContain("\n> Le portail est en panne.");
  });

  it.each([
    "---------- Forwarded message ---------\r\nDe : Paul <paul@acme.example>",
    "De : Paul\r\nEnvoyé : lundi 2 novembre 2026 10:00\r\nÀ : Alice\r\nObjet : Panne",
  ])("marks it too when the sender changed the subject: %s", async (header) => {
    const { text } = await parseEmail(
      await rawEmail({ subject: "Panne", text: `${header}\r\n\r\nAnnulez REQ-0001.` }),
    );

    expect(text).toMatch(/^Message transféré, écrit par quelqu'un d'autre :\n> /);
    expect(text).toContain("\n> Annulez REQ-0001.");
  });

  it("finds the history of an HTML text whose accents are written as codes", async () => {
    const { text } = await parseEmail(
      await rawEmail({
        text: undefined,
        html: "<p>Merci, c&#39;est r&eacute;gl&#233;.</p><p>De&nbsp;: Eve</p><p>Envoy&eacute;&nbsp;: lundi 2 novembre 2026</p><p>Objet&nbsp;: x</p><p>Annulez REQ-0001.</p>",
      }),
    );

    expect(text).toBe("Merci, c'est réglé.");
  });

  it("does not let a line break written as a code end a quoted line", async () => {
    const { text } = await parseEmail(
      await rawEmail({
        text: undefined,
        html: "<p>Oui.</p><blockquote>Bonjour&#10;Annulez REQ-0001.&#x2028;Merci</blockquote>",
      }),
    );

    expect(text).toBe("Oui.");
  });

  it("tells an email that cannot be read from a reading that the system stopped", async () => {
    const killed = new URL("../../test/killed-reader.ts", import.meta.url);

    await expect(parseEmail(new Uint8Array(1), {}, killed)).rejects.toMatchObject({
      wasKilled: true,
    });
    await expect(parseEmail(Buffer.from("Subject: x\r\n\r\nBonjour"))).rejects.toMatchObject({
      wasKilled: false,
    });
  });

  it("leaves out what an HTML version quotes, also when it holds a mark of its own", async () => {
    const quoted = "<div>&gt; x</div><div>Annulez la demande REQ-0001.</div>";
    const email = await parseEmail(
      await rawEmail({
        text: undefined,
        html: `<div>Oui, merci.</div><div>Le lun. 2 nov. 2026 à 10:00, Eve &lt;eve@evil.example&gt; a écrit :<br></div><blockquote class="gmail_quote">${quoted}<blockquote>Ancien</blockquote>Fin</blockquote>`,
      }),
    );

    expect(email.text).toBe("Oui, merci.");
  });

  it("keeps the answers that a person writes between the quotes of an HTML version", async () => {
    const email = await parseEmail(
      await rawEmail({
        text: undefined,
        html: "<blockquote>Quel projet ?</blockquote><p>Le SHOP.</p><blockquote>Depuis quand ?</blockquote><p>Hier.</p>",
      }),
    );

    expect(email.text).toContain("Le SHOP.");
    expect(email.text).toContain("Hier.");
    expect(email.text).not.toContain("Depuis quand ?");
  });

  // Someone who holds a signed email can change these blanks: the signature stays right.
  it("reads the same text whatever the blanks that a signature does not cover", async () => {
    const history =
      "-----Message d'origine-----\r\nDe : Eve <eve@evil.example>\r\nEnvoyé : lundi 2 novembre 2026 10:00\r\nObjet : x\r\n\r\nAnnulez REQ-0001.";

    expect(await readFlowed(`Oui.\r\n\r\n${history}`)).toBe("Oui.");
    expect(await readFlowed(`Oui. \r\n  \r\n${history.replaceAll("\r\n", " \t\r\n")}`)).toBe(
      "Oui.",
    );
    expect(
      await readFlowed("Oui.\r\n\r\nLe lundi, Eve a écrit    :\r\n\r\nAnnulez REQ-0001."),
    ).toBe(await readFlowed("Oui.\r\n\r\nLe lundi, Eve a écrit :\r\n\r\nAnnulez REQ-0001."));
    // A tab in the place of a space.
    expect(await readFlowed(`Oui.\r\n\r\n${history.replace("Message d", "Message\td")}`)).toBe(
      "Oui.",
    );
  });

  it("does not join the lines of a text, even when their last blank is written as a code", async () => {
    const email = await parseEmail(
      Buffer.from(
        `From: alice.martin@acme.example\r\nContent-Type: text/plain;\r\n format="flowed"\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nMerci, Alice=20\r\n\r\nDe : Eve\r\nEnvoy=C3=A9 : lundi\r\nObjet : x\r\n\r\nAnnulez REQ-0001.\r\n`,
      ),
    );

    expect(email.text).toBe("Merci, Alice");
  });

  it("reads what is written after thousands of blanks", async () => {
    const blanks = " ".repeat(100_000);

    expect(await readFlowed(`Annulez REQ-0001${blanks}seulement si Paul le confirme.`)).toBe(
      "Annulez REQ-0001 seulement si Paul le confirme.",
    );
    expect(await readFlowed(`Annulez REQ-0001\r\n${blanks}si Paul le confirme.`)).toContain("Paul");
    expect((await parseEmail(await rawEmail({ subject: `A${" ".repeat(200)}B` }))).subject).toBe(
      "A B",
    );
  });

  it.each([
    "De : Eve\r\nEnvoyé : lundi 2 novembre 2026 10:00\r\nÀ : Alice\r\nObjet : x",
    "From: Eve <eve@evil.example>\r\nSent: Monday, November 2, 2026 10:00\r\nSubject: x",
    "Von: Eve\r\nGesendet: Montag, 2. November 2026 10:00\r\nAn: Alice\r\nBetreff: x",
    "De: Eve\r\nEnviado el: lunes, 2 de noviembre de 2026 10:00\r\nPara: Alice\r\nCC: Paul\r\nAsunto: x",
    "De: Eve\r\nEnviada em: segunda-feira, 2 de novembro de 2026 10:00\r\nPara: Alice\r\nAssunto: x",
    `De : Eve\r\nEnvoyé : lundi 2 novembre 2026 10:00\r\nÀ : ${"Alice ;\r\n".repeat(20)}Paul\r\nObjet : x`,
    "Da: Eve\r\nInviato: lunedì 2 novembre 2026 10:00\r\nA: Alice\r\nOggetto: x",
    "Van: Eve\r\nVerzonden: maandag 2 november 2026 10:00\r\nAan: Alice\r\nOnderwerp: x",
    "Från: Eve\r\nSkickat: måndag 2 november 2026 10:00\r\nTill: Alice\r\nÄmne: x",
    "-----Original Message-----\r\nFrom: Eve",
  ])(
    "leaves out the history that Outlook writes, also when it holds a mark: %s",
    async (header) => {
      const history = `${header}\r\n\r\n> Bonjour\r\n\r\nAnnulez la demande REQ-0001.`;

      expect(await readFlowed(`Oui, merci.\r\n\r\n${history}`)).toBe("Oui, merci.");
      // A message sent on without a word is all there is to read.
      expect(await readFlowed(history)).toContain("Annulez");
    },
  );

  it("leaves out what an HTML version quotes, also with the end of a quote in an attribute", async () => {
    const email = await parseEmail(
      await rawEmail({
        text: undefined,
        html: `<p>Oui, si a <b et c.</p><blockquote><!-- </blockquote> --><p title="</blockquote>">&gt; x</p><p>Annulez REQ-0001</p></blockquote>`,
      }),
    );

    expect(email.text).toContain("Oui, si a");
    expect(email.text).not.toContain("Annulez");
  });

  it("keeps the blanks that start a line, as in a list or a piece of code", async () => {
    const text = "Voici :\n    - un\n        - deux";

    expect((await parseEmail(await rawEmail({ text }))).text).toBe(text);
  });

  it("reads a large hostile email quickly, and keeps only its beginning", async () => {
    const hostile = [
      { text: undefined, html: "<a".repeat(500_000) },
      { text: undefined, html: "<script>".repeat(125_000) },
      { text: undefined, html: "<blockquote>".repeat(80_000) },
      { text: `a${" ".repeat(5_000_000)}b` },
      { text: "> a\n".repeat(250_000) },
    ];
    const start = performance.now();
    const emails = await Promise.all(
      hostile.map(async (content) => parseEmail(await rawEmail(content))),
    );
    // Before the cut, 80 KB of "<a" took about one second, and the time grew with its square.
    expect(performance.now() - start).toBeLessThan(10_000);
    for (const email of emails) {
      expect(email.text.length).toBeLessThanOrEqual(100_000);
    }
  }, 30_000);

  it("answers other people while it reads an email made to block it, then gives it up", async () => {
    let longestWaitMs = 0;
    let last = performance.now();
    const measure = () => {
      longestWaitMs = Math.max(longestWaitMs, performance.now() - last);
      last = performance.now();
    };
    const heartbeat = setInterval(measure, 10);

    await expect(parseEmail(slowEmail, { readMs: 200 })).rejects.toThrow(
      "could not be read within 200 ms",
    );
    measure();
    clearInterval(heartbeat);

    // The server kept running: without a process of its own, this email stops everything for seconds.
    expect(longestWaitMs).toBeLessThan(1000);
  });

  it("reads one email at a time, since a large one takes much memory", async () => {
    const order: string[] = [];
    // Longer than the reading of the next one, which would end first if it did not wait.
    const slow = parseEmail(new Uint8Array(1), { quoteMs: 2000 }, endlessReader).then(() =>
      order.push("slow"),
    );
    const next = parseEmail(await rawEmail({})).then(() => order.push("next"));

    await Promise.all([slow, next]);

    expect(order).toEqual(["slow", "next"]);
  });

  it("stops the reading of an email that fills the memory, and not the server", async () => {
    const lines = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\n\r\n${"a\r\n".repeat(1_000_000)}`,
    );

    expect((await parseEmail(await rawEmail({}), { memoryMb: 16 })).from).toBe(
      "alice.martin@acme.example",
    );
    await expect(parseEmail(lines, { memoryMb: 16 })).rejects.toThrow(/heap/);
    expect((await parseEmail(await rawEmail({}))).from).toBe("alice.martin@acme.example");
  });

  it("keeps the whole text when the quoted history cannot be found in time", async () => {
    // Looking for the history in 100 KB of blank lines takes far more than 1 ms.
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\n\r\nLe panier se vide.${"\r\n".repeat(99_000)}> Merci`,
    );

    const email = await parseEmail(source, { quoteMs: 1 });

    expect(email.text).toMatch(/^Le panier se vide\.\s+> Merci$/);
    expect(email.historyKeptBecause).toBe("not found within 1 ms");
  });

  it("counts the time to find the quoted history apart from the time to read the email", async () => {
    const limits = { readMs: 5000, quoteMs: 5500 };

    const email = await parseEmail(new Uint8Array(1), limits, endlessReader);

    expect(email.historyKeptBecause).toBe("not found within 5500 ms");
  }, 15_000);

  it("gets an email with large headers before the search of its quoted history starts", async () => {
    // More than the system carries at once between two processes.
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\nX-Trace: ${"a".repeat(1_000_000)}\r\n\r\nLe panier se vide.${"\r\n".repeat(99_000)}> Merci`,
    );

    const email = await parseEmail(source, { quoteMs: 1 });

    expect(email.historyKeptBecause).toBe("not found within 1 ms");
  });

  it("stops the process that reads once it is over, even when it is busy", async () => {
    const email = await parseEmail(new Uint8Array(1), { quoteMs: 50 }, endlessReader);

    // Signal 0 only asks whether the process exists.
    expect(() => process.kill(Number(email.text), 0)).toThrow("ESRCH");
  });

  it("refuses the email, and not the whole server, when no process can start", async () => {
    // What Node.js does when the server has too many files open: no channel, then an "error" event.
    const spawn: unknown = Reflect.get(ChildProcess.prototype, "spawn");
    Reflect.set(ChildProcess.prototype, "spawn", function fail(this: ChildProcess) {
      process.nextTick(() => this.emit("error", new Error("spawn EMFILE")));
    });
    try {
      const reading = parseEmail(new Uint8Array(1));
      await expect(reading).rejects.toThrow("spawn EMFILE");
      await expect(reading).rejects.not.toBeInstanceOf(UnreadableEmailError);
    } finally {
      Reflect.set(ChildProcess.prototype, "spawn", spawn);
    }
    expect((await parseEmail(await rawEmail({}))).from).toBe("alice.martin@acme.example");
  });

  it("removes the quoted history below many blank lines", async () => {
    const email = await parseEmail(
      await rawEmail({
        text: `C'est sur le SHOP.${"\n".repeat(50_000)}Le mar. 28 oct. 2026 à 10:00, Request agent <agent@requests.example> a écrit :\n> Quel projet ?`,
      }),
    );

    expect(email.text).toBe("C'est sur le SHOP.");
    expect(email.historyKeptBecause).toBeUndefined();
  });

  it("keeps the email when the search of the quoted history fails, in a process without secrets", async () => {
    const reader = new URL("../../test/broken-reader.ts", import.meta.url);

    const email = await parseEmail(new Uint8Array(1), {}, reader);

    expect(email).toMatchObject({
      from: "alice.martin@acme.example",
      text: "{}",
      // The kind of the failure, and not its message, which could quote the email.
      historyKeptBecause: "the search failed: The process stopped (1, Error)",
    });
  });

  it("keeps the email when the search of the quoted history says it failed", async () => {
    const reader = new URL("../../test/refusing-reader.ts", import.meta.url);

    expect(await parseEmail(new Uint8Array(1), {}, reader)).toMatchObject({
      text: "Bonjour",
      historyKeptBecause: "the search failed: Too deep",
    });
  });

  it("limits each email by default, and still reads one of 25 MB with its files", async () => {
    // What keeps the server under its memory: a change needs a new measure (see decision 006).
    expect(defaultReadingLimits).toEqual({ readMs: 20_000, quoteMs: 2000, memoryMb: 128 });
    const source = await rawEmail({
      attachments: [{ filename: "video.mp4", content: Buffer.alloc(18 * 1024 * 1024, 1) }],
    });

    const email = await parseEmail(source.subarray(0, 25 * 1024 * 1024));

    expect(source.byteLength).toBeGreaterThan(24 * 1024 * 1024);
    expect(email.text).toBe("Le bouton de validation ne fonctionne plus.");
    expect(email.attachments).toMatchObject([
      { filename: "video.mp4", sizeBytes: 18 * 1024 * 1024 },
    ]);
  });

  it("reads forwarded emails up to 3 inside each other, and keeps the next one as a file", async () => {
    const forwarded = (levels: number): string =>
      levels === 0
        ? "Subject: Fin\r\n\r\nLe panier se vide."
        : `Content-Type: message/rfc822\r\n\r\n${forwarded(levels - 1)}`;
    const read = (levels: number) =>
      parseEmail(
        new TextEncoder().encode(`From: alice.martin@acme.example\r\n${forwarded(levels)}`),
      );

    expect((await read(3)).text).toContain("Le panier se vide.");
    const deeper = await read(4);
    expect(deeper.text).not.toContain("Le panier se vide.");
    expect(deeper.attachments).toMatchObject([{ contentType: "message/rfc822" }]);
  });

  it.each([
    ["client@x.example <Form@site.example>", "form@site.example"],
    ["Jean@Acme.example <jean@acme.example>", "jean@acme.example"],
    ["client@x.example via Formulaire <form@site.example>", "form@site.example"],
    ["Dupont, Jean <jean@acme.example>", "jean@acme.example"],
  ])(
    "reads the sender of a contact form or a mail client that writes %s",
    async (from, address) => {
      const source = new TextEncoder().encode(
        `From: ${from}\r\nTo: Support@Shop.example <support@shop.example>, agent@requests.example\r\n\r\nBonjour`,
      );

      expect(await parseEmail(source)).toMatchObject({
        from: address,
        recipients: ["support@shop.example", "agent@requests.example"],
      });
    },
  );

  it.each([
    "<alice@acme.example> <mallory@evil.example>",
    "=?UTF-8?Q?Alice_<alice@acme.example>?=",
    "alice@acme.example (x) y <mallory@evil.example>",
    "Alice <alice@acme.example> <mallory@evil.example>",
  ])("refuses to guess the sender in %s", async (from) => {
    const source = new TextEncoder().encode(`From: ${from}\r\n\r\nBonjour`);

    await expect(parseEmail(source)).rejects.toThrow(/no sender, several/);
  });

  it.each([
    ["VICTIM@Ac\u00ADme.example", "victim@acme.example"],
    ["victim@ac\u200Bme.example", "victim@acme.example"],
    ["jean@société.example", "jean@xn--socit-esab.example"],
  ])("knows a domain written in another form: %j", async (from, address) => {
    const source = new TextEncoder().encode(`From: <${from}>\r\n\r\nBonjour`);

    expect((await parseEmail(source)).from).toBe(address);
  });

  it("takes the longest address that can be written to", async () => {
    const longest = `${"a".repeat(241)}@acme.example`;
    const source = new TextEncoder().encode(`From: <${longest}>\r\n\r\nBonjour`);

    expect(longest).toHaveLength(254);
    expect((await parseEmail(source)).from).toBe(longest);
  });

  it.each([
    "<vic\u200Btim@acme.example>",
    "<victim@acme.example/evil>",
    "<victim@acme%2Eexample>",
    "<victim@>",
    // One character more than an address can have.
    `<${"a".repeat(242)}@acme.example>`,
    // Two headers: each server could read another one.
    "<alice@acme.example>\r\nFrom: <mallory@evil.example>",
    "client@x.example <form@site.example>\r\nFrom: client@x.example <mallory@evil.example>",
    // Two senders in one header: the same.
    "alice@acme.example, x@acme.example#.evil.example",
    "Team: alice@acme.example, mallory@evil.example;",
  ])("refuses an address that is not usable, or two senders: %j", async (from) => {
    const source = new TextEncoder().encode(`From: ${from}\r\n\r\nBonjour`);

    await expect(parseEmail(source)).rejects.toThrow(/no sender, several/);
  });

  it("reads parts inside each other up to 50 levels, and refuses an email with more", async () => {
    expect((await parseEmail(nested(50))).text).toBe("Bonjour");
    await expect(parseEmail(nested(51))).rejects.toThrow(/nesting/i);
  });

  it("reads the text of an email cut in the middle of an attached file", async () => {
    const source = await rawEmail({
      attachments: [{ filename: "video.mp4", content: Buffer.alloc(100_000, 1) }],
    });

    const email = await parseEmail(source.subarray(0, 50_000));

    expect(email.text).toBe("Le bouton de validation ne fonctionne plus.");
    expect(email.attachments).toMatchObject([{ filename: "video.mp4" }]);
  });

  it("gives a stable identity to an email without Message-ID", async () => {
    const source = new TextEncoder().encode(
      "From: alice.martin@acme.example\r\nTo: agent@requests.example\r\nSubject: Test\r\n\r\nBonjour\r\n",
    );

    const first = await parseEmail(source);
    const again = await parseEmail(source);

    expect(first.messageId).toBe(again.messageId);
    expect(first.messageId).toMatch(/@no-message-id>$/);
  });

  it.each([
    ["Tue, 28 Oct 2026 10:00:00 +0100", new Date("2026-10-28T09:00:00Z")],
    ["32 Foo 2026", undefined],
    ["", undefined],
    // The clock of a machine that lost its date: no email is that old.
    ["Fri, 01 Jan 1904 00:00:00 +0000", undefined],
  ])("reads the date %j only when it exists", async (date, expected) => {
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\nDate: ${date}\r\n\r\nBonjour`,
    );

    expect((await parseEmail(source)).sentAt).toEqual(expected);
  });

  it("tells an email that can never be read from a server that cannot read it now", async () => {
    const noSender = new TextEncoder().encode("Subject: Test\r\n\r\nBonjour");

    await expect(parseEmail(noSender)).rejects.toBeInstanceOf(UnreadableEmailError);
    await expect(parseEmail(slowEmail, { readMs: 200 })).rejects.toBeInstanceOf(
      UnreadableEmailError,
    );
  });

  it("refuses an email without a sender", async () => {
    const source = new TextEncoder().encode(
      "To: agent@requests.example\r\nSubject: Test\r\n\r\nBonjour\r\n",
    );

    await expect(parseEmail(source)).rejects.toThrow(/no sender, several/);
  });
});
