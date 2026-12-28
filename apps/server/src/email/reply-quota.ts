import { createRateLimiter, type RateLimit } from "@request-agent/core";

import type { Identity } from "../inbox.ts";
import { domainOf, mailboxOf } from "./address.ts";

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

// Answers sent to one mailbox. A person the company knows may write often, and another verified
// sender gets as many answers as the agent handles messages for them. A sender who is not verified,
// whose address may be someone else's, gets at most one notice a day, so the agent cannot be used to
// send many emails to a victim. These counts also stop a loop with another automatic system.
export const replyRates = {
  known: { max: 30, windowMs: hourMs, maxKeys: 10_000, forgetsOldest: true },
  verified: { max: 20, windowMs: dayMs, maxKeys: 10_000, forgetsOldest: true },
  unverified: { max: 1, windowMs: dayMs, maxKeys: 100_000 },
  // A stranger can name as many addresses of one domain as they want.
  unverifiedDomain: { max: 20, windowMs: dayMs, maxKeys: 100_000 },
  // A mail service closes a mailbox that sends too much: 500 emails a day at Gmail. Strangers get half
  // of it at most, so the people the company knows always have their answers.
  verifiedStrangers: { max: 150, windowMs: dayMs, maxKeys: 1 },
  unverifiedStrangers: { max: 100, windowMs: dayMs, maxKeys: 1 },
} satisfies Record<string, RateLimit>;

export function createReplyQuota() {
  const known = createRateLimiter(replyRates.known);
  const verified = createRateLimiter(replyRates.verified);
  const verifiedStrangers = createRateLimiter(replyRates.verifiedStrangers);
  const unverified = createRateLimiter(replyRates.unverified);
  const unverifiedDomain = createRateLimiter(replyRates.unverifiedDomain);
  const unverifiedStrangers = createRateLimiter(replyRates.unverifiedStrangers);

  return {
    // Whether one more answer can go to this address, whatever way its mailbox is written.
    take(address: string, { trust, isKnown }: Identity): boolean {
      const mailbox = mailboxOf(address);
      if (isKnown) {
        return known.take(mailbox).allowed;
      }
      // From the narrowest to the widest: a refused answer does not use up the share of the others.
      return trust === "VERIFIED"
        ? verified.take(mailbox).allowed && verifiedStrangers.take("all").allowed
        : unverified.take(mailbox).allowed &&
            unverifiedDomain.take(domainOf(mailbox)).allowed &&
            unverifiedStrangers.take("all").allowed;
    },
  };
}
