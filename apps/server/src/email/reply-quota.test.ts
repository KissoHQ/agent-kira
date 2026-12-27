import { describe, expect, it } from "vitest";

import { createReplyQuota, replyRates } from "./reply-quota.ts";

describe("createReplyQuota", () => {
  it("sends one notice to a mailbox, whatever way its address is written", () => {
    const quota = createReplyQuota();

    expect(quota.take("alice.martin@gmail.com", "UNVERIFIED")).toBe(true);
    expect(quota.take("alicemartin+shop@googlemail.com", "UNVERIFIED")).toBe(false);
    expect(quota.take("alice.martin@acme.example", "UNVERIFIED")).toBe(true);
    expect(quota.take("alicemartin@acme.example", "UNVERIFIED")).toBe(true);
  });

  it("bounds the notices sent to one domain, and still answers its verified senders", () => {
    const quota = createReplyQuota();
    const { max } = replyRates.unverifiedDomain;
    const sent = Array.from({ length: max + 5 }, (_, index) =>
      quota.take(`person${index}@acme.example`, "UNVERIFIED"),
    ).filter(Boolean);

    expect(sent).toHaveLength(max);
    expect(quota.take("bruno@globex.example", "UNVERIFIED")).toBe(true);
    expect(quota.take("person1@acme.example", "VERIFIED")).toBe(true);
  });
});
