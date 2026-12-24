import { describe, expect, it } from "vitest";

import { rawEmail } from "../../test/emails.ts";
import { parseEmail } from "./parse.ts";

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

  it("reads a large hostile email quickly, and keeps only its beginning", async () => {
    const hostile = [
      { text: undefined, html: "<a".repeat(500_000) },
      { text: undefined, html: "<script>".repeat(125_000) },
      { text: "> a\n".repeat(250_000) },
    ];
    const start = performance.now();
    const emails = await Promise.all(
      hostile.map(async (content) => parseEmail(await rawEmail(content))),
    );
    // Before the cut, 80 KB of "<a" took about one second, and the time grew with its square.
    expect(performance.now() - start).toBeLessThan(3000);
    for (const email of emails) {
      expect(email.text.length).toBeLessThanOrEqual(100_000);
    }
  });

  it("answers other people while it reads an email made to block it, then keeps its whole text", async () => {
    // 100 KB of blank lines: finding the quoted history in them takes more than a minute.
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\nSubject: Panier\r\n\r\nLe panier se vide.${"\r\n".repeat(99_000)}Merci`,
    );
    let longestWaitMs = 0;
    let last = performance.now();
    const heartbeat = setInterval(() => {
      longestWaitMs = Math.max(longestWaitMs, performance.now() - last);
      last = performance.now();
    }, 10);

    const email = await parseEmail(source, { readMs: 20_000, quoteMs: 300 });
    clearInterval(heartbeat);

    expect(email.text).toMatch(/^Le panier se vide\.\s+Merci$/);
    // The server kept running: without a thread of its own, this email stops everything.
    expect(longestWaitMs).toBeLessThan(250);
  });

  it("gives up an email that takes too long to read", async () => {
    await expect(parseEmail(await rawEmail({}), { readMs: 1, quoteMs: 300 })).rejects.toThrow(
      "could not be read within 1 ms",
    );
  });

  it("refuses an email made of too many parts inside each other", async () => {
    const levels = Array.from(
      { length: 60 },
      (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`,
    );
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\n${levels.join("")}\r\nBonjour`,
    );

    await expect(parseEmail(source)).rejects.toThrow(/nesting/i);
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

  it("refuses an email without a sender", async () => {
    const source = new TextEncoder().encode(
      "To: agent@requests.example\r\nSubject: Test\r\n\r\nBonjour\r\n",
    );

    await expect(parseEmail(source)).rejects.toThrow(/no sender/);
  });
});
