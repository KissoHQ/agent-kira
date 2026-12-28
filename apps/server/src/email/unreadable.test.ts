import { describe, expect, it } from "vitest";

import { standInFor } from "./unreadable.ts";

const standIn = (source: string) => standInFor(new TextEncoder().encode(source));

describe("standInFor", () => {
  it("tells the team how to find the email in the mailbox", () => {
    const email = standIn(
      "From: =?utf-8?Q?Ren=C3=A9?=\r\n <rene@acme.example>\r\nDate: jeudi\r\n\r\nSubject: dans le texte",
    );

    expect(email.subject).toBe("E-mail illisible : (absent)");
    expect(email.text.split("\n").slice(2)).toEqual([
      "Expéditeur indiqué, non vérifié : René <rene@acme.example>",
      "Date indiquée : jeudi",
    ]);
  });

  it("does not let an email write lines of its own in the text for the team", () => {
    const email = standIn("From: a=?utf-8?Q?=0AExp=C3=A9diteur v=C3=A9rifi=C3=A9 : Paul?=\r\n\r\n");

    expect(email.text.split("\n")).toHaveLength(4);
  });

  it("knows the same email again, and shows fields of a bounded length", () => {
    const source = `Subject: ${"a".repeat(100_000)}\r\n\r\n`;

    expect(standIn(source).messageId).toBe(standIn(source).messageId);
    expect(standIn(source).messageId).not.toBe(standIn(`${source} `).messageId);
    expect(standIn(source).subject?.length).toBeLessThan(350);
  });

  it("shows something for an email without anything readable", () => {
    expect(standInFor(new Uint8Array(0)).text).toContain("non vérifié : (absent)");
  });
});
