import { createRateLimiter, type RateLimit } from "@request-agent/core";

import { mailboxOf } from "./email/address.ts";
import type { Identity } from "./inbox.ts";

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

// Messages given to the model, which costs money and time. Beyond, a message is filed for a person as
// it is: nothing is lost, and nobody can spend the budget of the model by writing a lot.
export const agentRates = {
  // More than a person can write: it only stops two programs that answer each other.
  known: { max: 100, windowMs: hourMs, maxKeys: 10_000, forgetsOldest: true },
  stranger: { max: 20, windowMs: dayMs, maxKeys: 10_000, forgetsOldest: true },
  // A stranger can write from as many addresses as they want, of one domain or of many.
  strangerDomain: { max: 100, windowMs: dayMs, maxKeys: 10_000, forgetsOldest: true },
  strangers: { max: 500, windowMs: dayMs, maxKeys: 1 },
} satisfies Record<string, RateLimit>;

// Counts the messages of a channel given to the model. Senders who are verified, those who are not
// and the people the company knows are counted apart: whoever writes under the name of someone else
// uses up neither the share of this person nor the one of the real senders.
export function createAgentQuota(now?: () => number) {
  const known = createRateLimiter(agentRates.known, now);
  const countStrangers = () => ({
    sender: createRateLimiter(agentRates.stranger, now),
    domain: createRateLimiter(agentRates.strangerDomain, now),
    all: createRateLimiter(agentRates.strangers, now),
  });
  const strangers = { VERIFIED: countStrangers(), UNVERIFIED: countStrangers() };

  return {
    // Whether one more message of this sender can go to the model.
    take(sender: string, { trust, isKnown }: Identity): boolean {
      const mailbox = mailboxOf(sender);
      if (isKnown) {
        return known.take(mailbox).allowed;
      }
      const counts = strangers[trust];
      const domain = mailbox.slice(mailbox.lastIndexOf("@") + 1);
      // From the narrowest to the widest: a refused message does not use up the share of the others.
      return (
        counts.sender.take(mailbox).allowed &&
        counts.domain.take(domain).allowed &&
        counts.all.take("all").allowed
      );
    },
  };
}
