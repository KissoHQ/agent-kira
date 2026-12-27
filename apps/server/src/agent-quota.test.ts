import { describe, expect, it } from "vitest";

import { agentRates, createAgentQuota } from "./agent-quota.ts";
import type { Identity } from "./inbox.ts";

const known: Identity = { trust: "VERIFIED", isKnown: true };
const verified: Identity = { trust: "VERIFIED", isKnown: false };
const unverified: Identity = { trust: "UNVERIFIED", isKnown: false };

// How many of these messages go to the model.
function taken(
  quota: ReturnType<typeof createAgentQuota>,
  count: number,
  senderOf: (index: number) => string,
  identity: Identity,
): number {
  return Array.from({ length: count }, (_, index) => quota.take(senderOf(index), identity)).filter(
    (beyond) => beyond === undefined,
  ).length;
}

describe("createAgentQuota", () => {
  it("counts together the addresses of one mailbox", () => {
    const quota = createAgentQuota();
    const { max } = agentRates.stranger;

    expect(taken(quota, max + 5, (index) => `eve+${index}@evil.example`, unverified)).toBe(max);
    expect(quota.take("paul@evil.example", unverified)).toBeUndefined();
  });

  it("bounds the messages of one company, then those of all the strangers", () => {
    const quota = createAgentQuota();
    const { max } = agentRates.strangerOrigin;

    expect(taken(quota, max + 5, (index) => `eve${index}@evil.example`, unverified)).toBe(max);
    const left = agentRates.strangers.max - max;
    expect(taken(quota, 1000, (index) => `eve@evil${index}.example`, unverified)).toBe(left);
  });

  it("tells whether the sender wrote too much, or others used up a limit they share", () => {
    const quota = createAgentQuota();
    taken(quota, agentRates.stranger.max, () => "eve@evil.example", unverified);
    expect(quota.take("eve@evil.example", unverified)).toBe("SENDER");

    taken(quota, 2000, (index) => `eve@evil${index}.example`, unverified);
    expect(quota.take("paul@shop.example", unverified)).toBe("SHARED");
  });

  it("never lets strangers use up the share of the real senders", () => {
    const quota = createAgentQuota();
    taken(quota, 2000, (index) => `alice@acme${index % 50}.example`, unverified);

    expect(quota.take("alice@acme1.example", unverified)).toBe("SENDER");
    expect(quota.take("alice@acme1.example", verified)).toBeUndefined();
    expect(quota.take("alice@acme1.example", known)).toBeUndefined();
  });

  it("does not make the people of a public mail service share a limit, once proved", () => {
    const quota = createAgentQuota();
    const { max } = agentRates.strangerOrigin;

    expect(taken(quota, max + 5, (index) => `eve${index}@gmail.com`, unverified)).toBe(max);
    expect(taken(quota, max + 5, (index) => `paul${index}@gmail.com`, verified)).toBe(max + 5);
  });

  it("counts by network address the people who only typed their email", () => {
    const quota = createAgentQuota();
    const { max } = agentRates.strangerOrigin;
    const typed = Array.from({ length: max + 5 }, (_, index) =>
      quota.take(`eve${index}@gmail.com`, unverified, "203.0.113.7"),
    );

    expect(typed.filter((beyond) => beyond === undefined)).toHaveLength(max);
    // Eve typed the email of Paul many times: Paul still has his share, from his own address.
    taken(quota, 1, () => "paul@gmail.com", unverified);
    expect(quota.take("paul@gmail.com", unverified, "198.51.100.4")).toBeUndefined();
  });

  it("tells once in a period that a limit is reached", () => {
    let time = 0;
    const told: string[] = [];
    const quota = createAgentQuota({ now: () => time, onLimit: (limit) => told.push(limit) });
    const { max, windowMs } = agentRates.stranger;

    taken(quota, max + 5, () => "eve@evil.example", unverified);
    expect(told).toEqual(["stranger"]);
    time = windowMs;
    taken(quota, max + 5, () => "eve@evil.example", unverified);
    expect(told).toEqual(["stranger", "stranger"]);
  });

  it("stops two programs that answer each other, for an hour", () => {
    let time = 0;
    const quota = createAgentQuota({ now: () => time });
    const { max, windowMs } = agentRates.known;

    expect(taken(quota, max + 5, () => "alice@acme.example", known)).toBe(max);
    time = windowMs;
    expect(quota.take("alice@acme.example", known)).toBeUndefined();
  });
});
