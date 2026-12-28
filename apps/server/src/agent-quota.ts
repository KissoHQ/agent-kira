import { createRateLimiter, type MessageLimit, type RateLimit } from "@request-agent/core";

import { domainOf, isPublicDomain, mailboxOf } from "./email/address.ts";
import type { Identity } from "./inbox.ts";

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

// Messages given to the model, which costs money and time. Beyond, a message is filed for a person as
// it is: nothing is lost, and strangers cannot spend the budget of the model by writing a lot.
export const agentRates = {
  // More than a person can write: it only stops two programs that answer each other.
  known: { max: 100, windowMs: hourMs, maxKeys: 10_000, forgetsOldest: true },
  stranger: { max: 20, windowMs: dayMs, maxKeys: 10_000, forgetsOldest: true },
  // A stranger can write under as many names as they want, from one domain or one network address.
  strangerOrigin: { max: 100, windowMs: dayMs, maxKeys: 10_000, forgetsOldest: true },
  strangers: { max: 500, windowMs: dayMs, maxKeys: 1 },
} satisfies Record<string, RateLimit>;

type LimitName = keyof typeof agentRates;

export interface AgentQuotaOptions {
  // Told when a limit is reached, once in its period.
  onLimit?: (limit: LimitName) => void;
  now?: () => number;
}

// Counts the messages of a channel given to the model. Senders who are verified, those who are not
// and the people the company knows are counted apart: whoever writes under the name of someone else
// uses up neither the share of this person nor the one of the real senders.
export function createAgentQuota({ onLimit, now = Date.now }: AgentQuotaOptions = {}) {
  function count(name: LimitName) {
    const limiter = createRateLimiter(agentRates[name], now);
    let toldAt: number | undefined;
    return (key: string): boolean => {
      const { allowed } = limiter.take(key);
      if (!allowed && (toldAt === undefined || now() - toldAt >= agentRates[name].windowMs)) {
        toldAt = now();
        onLimit?.(name);
      }
      return allowed;
    };
  }
  const countStrangers = () => ({
    sender: count("stranger"),
    origin: count("strangerOrigin"),
    all: count("strangers"),
  });
  const known = count("known");
  const strangers = { VERIFIED: countStrangers(), UNVERIFIED: countStrangers() };

  return {
    // Counts one more message of this sender. Undefined when it can go to the model, or else the limit
    // it is beyond. The network address counts when the sender only typed their email, which proves
    // nothing.
    take(sender: string, { trust, isKnown }: Identity, address?: string): MessageLimit | undefined {
      const mailbox = mailboxOf(sender);
      if (isKnown) {
        return known(mailbox) ? undefined : "SENDER";
      }
      const counts = strangers[trust];
      const networkAddress = trust === "VERIFIED" ? undefined : address;
      const domain = domainOf(mailbox);
      // The people of a public mail service, proved to be themselves, do not share a limit.
      const isAlone =
        networkAddress === undefined && trust === "VERIFIED" && isPublicDomain(domain);
      // From the narrowest to the widest: a refused message does not use up the share of the others.
      if (!counts.sender(networkAddress === undefined ? mailbox : `${networkAddress} ${mailbox}`)) {
        return "SENDER";
      }
      return (isAlone || counts.origin(networkAddress ?? domain)) && counts.all("all")
        ? undefined
        : "SHARED";
    },
  };
}
