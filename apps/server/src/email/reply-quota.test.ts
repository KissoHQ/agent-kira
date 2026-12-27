import { describe, expect, it } from "vitest";

import type { Identity } from "../inbox.ts";
import { createReplyQuota, replyRates } from "./reply-quota.ts";

const known: Identity = { trust: "VERIFIED", isKnown: true };
const verified: Identity = { trust: "VERIFIED", isKnown: false };
const unverified: Identity = { trust: "UNVERIFIED", isKnown: false };

describe("createReplyQuota", () => {
  it("sends one notice to a mailbox, whatever way its address is written", () => {
    const quota = createReplyQuota();

    expect(quota.take("alice.martin@gmail.com", unverified)).toBe(true);
    expect(quota.take("alicemartin+shop@googlemail.com", unverified)).toBe(false);
    expect(quota.take("alice.martin@acme.example", unverified)).toBe(true);
    expect(quota.take("alicemartin@acme.example", unverified)).toBe(true);
  });

  it("bounds the notices sent to one domain, and still answers its verified senders", () => {
    const quota = createReplyQuota();
    const { max } = replyRates.unverifiedDomain;
    const sent = Array.from({ length: max + 5 }, (_, index) =>
      quota.take(`person${index}@acme.example`, unverified),
    ).filter(Boolean);

    expect(sent).toHaveLength(max);
    expect(quota.take("bruno@globex.example", unverified)).toBe(true);
    expect(quota.take("person1@acme.example", verified)).toBe(true);
  });

  it("does not let one verified stranger take the answers of the others", () => {
    const quota = createReplyQuota();
    const sent = (from: string, identity: Identity) =>
      Array.from({ length: 200 }, () => quota.take(from, identity)).filter(Boolean).length;

    expect(sent("eve@evil.example", verified)).toBe(20);
    expect(quota.take("paul@shop.example", verified)).toBe(true);
    expect(sent("bruno@globex.example", known)).toBe(30);
  });

  it("keeps enough emails of the day for the people the company knows", () => {
    const quota = createReplyQuota();
    // As many strangers as one person can invent, each from a domain of its own.
    const strangers = Array.from({ length: 2000 }, (_, index) => `eve@evil${index}.example`);
    const sent = strangers.flatMap((address) => [
      quota.take(address, verified),
      quota.take(address, unverified),
    ]);

    // Gmail closes a mailbox that sends more than 500 emails a day.
    expect(sent.filter(Boolean)).toHaveLength(250);
    expect(quota.take("paul@acme.example", known)).toBe(true);
  });
});
