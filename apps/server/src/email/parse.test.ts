import { describe, expect, it } from "vitest";

import { rawEmail } from "../../test/emails.ts";
import { parseEmail } from "./parse.ts";

// An email whose many parts and lines take seconds to read: each line is compared with each part.
function slowEmail(): Uint8Array {
  const levels = Array.from(
    { length: 49 },
    (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`,
  );
  return new TextEncoder().encode(
    `From: alice.martin@acme.example\r\n${levels.join("")}\r\n${"--b\r\n".repeat(1_500_000)}`,
  );
}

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

  it("answers other people while it reads an email made to block it, then gives it up", async () => {
    let longestWaitMs = 0;
    let last = performance.now();
    const measure = () => {
      longestWaitMs = Math.max(longestWaitMs, performance.now() - last);
      last = performance.now();
    };
    const heartbeat = setInterval(measure, 10);

    await expect(parseEmail(slowEmail(), { readMs: 500 })).rejects.toThrow(
      "could not be read within 500 ms",
    );
    measure();
    clearInterval(heartbeat);

    // The server kept running: without a thread of its own, this email stops everything.
    expect(longestWaitMs).toBeLessThan(250);
  });

  it("reads one email at a time, since a large one takes much memory", async () => {
    const order: string[] = [];
    const slow = parseEmail(slowEmail(), { readMs: 500 }).catch(() => order.push("slow"));
    const next = parseEmail(await rawEmail({})).then(() => order.push("next"));

    await Promise.all([slow, next]);

    expect(order).toEqual(["slow", "next"]);
  });

  it("stops the reading of an email that fills the memory, and not the server", async () => {
    const lines = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\n\r\n${"a\r\n".repeat(1_000_000)}`,
    );

    await expect(parseEmail(lines, { memoryMb: 16 })).rejects.toThrow(/memory limit/);
    expect((await parseEmail(await rawEmail({}))).from).toBe("alice.martin@acme.example");
  });

  it("keeps the whole text when the quoted history cannot be found in time", async () => {
    // Looking for the history in 100 KB of blank lines takes far more than 1 ms.
    const source = new TextEncoder().encode(
      `From: alice.martin@acme.example\r\n\r\nLe panier se vide.${"\r\n".repeat(99_000)}> Merci`,
    );

    const email = await parseEmail(source, { quoteMs: 1 });

    expect(email.text).toMatch(/^Le panier se vide\.\s+> Merci$/);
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

  it("refuses an email without a sender", async () => {
    const source = new TextEncoder().encode(
      "To: agent@requests.example\r\nSubject: Test\r\n\r\nBonjour\r\n",
    );

    await expect(parseEmail(source)).rejects.toThrow(/no sender/);
  });
});
