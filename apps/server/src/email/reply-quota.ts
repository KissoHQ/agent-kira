import { createRateLimiter, type RateLimit, type Trust } from "@request-agent/core";

import { mailboxOf } from "./address.ts";

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

// Answers sent to one mailbox. A verified sender may write often; a sender who is not verified,
// whose address may be someone else's, gets at most one notice a day, so the agent cannot be used to
// send many emails to a victim. These counts also stop a loop with another automatic system.
export const replyRates = {
  verified: { max: 30, windowMs: hourMs, maxKeys: 10_000 },
  unverified: { max: 1, windowMs: dayMs, maxKeys: 100_000 },
  // A stranger can name as many addresses of one domain as they want.
  unverifiedDomain: { max: 100, windowMs: dayMs, maxKeys: 100_000 },
} satisfies Record<string, RateLimit>;

export function createReplyQuota() {
  const verified = createRateLimiter(replyRates.verified);
  const unverified = createRateLimiter(replyRates.unverified);
  const unverifiedDomain = createRateLimiter(replyRates.unverifiedDomain);

  return {
    // Whether one more answer can go to this address, whatever way its mailbox is written.
    take(address: string, trust: Trust): boolean {
      const mailbox = mailboxOf(address);
      if (trust === "VERIFIED") {
        return verified.take(mailbox).allowed;
      }
      const domain = mailbox.slice(mailbox.lastIndexOf("@") + 1);
      return unverified.take(mailbox).allowed && unverifiedDomain.take(domain).allowed;
    },
  };
}
