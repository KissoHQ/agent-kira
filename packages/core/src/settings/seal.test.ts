import { expect, it } from "vitest";

import { createSealer } from "./seal.ts";

const sealer = createSealer("s".repeat(32));
const context = "EMAIL imap.example.com";

it("gives a text back with the same secret and context only", () => {
  const sealed = sealer.seal("mot de passe é", context);

  expect(sealer.open(sealed, context)).toBe("mot de passe é");
  expect(createSealer("s".repeat(32)).open(sealed, context)).toBe("mot de passe é");
  expect(createSealer("t".repeat(32)).open(sealed, context)).toBeUndefined();
  expect(sealer.open(sealed, "EMAIL imap.evil.example")).toBeUndefined();
});

it("hides the text, and never writes it twice the same way", () => {
  const [first, second] = [sealer.seal("secret", context), sealer.seal("secret", context)];

  expect(first).not.toContain("secret");
  expect(Buffer.from(first.split(".")[1] ?? "", "base64url").toString()).not.toContain("secret");
  expect(first).not.toBe(second);
});

it("refuses a text that was changed, cut, or that it did not seal", () => {
  const sealed = sealer.seal("secret", context);
  const bytes = Buffer.from(sealed.split(".")[1] ?? "", "base64url");
  const last = bytes.length - 1;
  bytes[last] = (bytes[last] ?? 0) ^ 1;

  for (const wrong of [
    `v1.${bytes.toString("base64url")}`,
    sealed.slice(0, 20),
    sealed.replace("v1.", "v2."),
    "",
    "v1.",
  ]) {
    expect(sealer.open(wrong, context)).toBeUndefined();
  }
});
