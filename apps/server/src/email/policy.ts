import type { Trust } from "@request-agent/core";

import { usualDomain } from "./address.ts";
import type { ParsedEmail } from "./parse.ts";
import { checkSignature } from "./signature.ts";

export interface TrustSettings {
  // authserv-id of the receiving mail server, such as mx.google.com, or undefined when none is
  // trusted.
  trustedAuthservId: string | undefined;
  // Local tests only: every sender counts as verified.
  trustAllSenders: boolean;
  // DNS servers asked for the keys that sign the emails, by default those of the machine.
  dnsServers?: string[];
}

const header = (email: Pick<ParsedEmail, "headers">, key: string) =>
  email.headers.find((field) => field.key.toLowerCase() === key)?.value;

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

// Splits an Authentication-Results header into its parts (RFC 8601, section 2.2): the name of the
// server, then one part per result. The receiving server copies there what the sender chose, such as
// the address they send from, in quotes or in a comment: a quoted text is replaced by a mark and a
// comment is removed, so nothing written inside is ever read as a result. Undefined when a quote or
// a comment does not end: what follows cannot be told apart from it.
function partsOf(value: string): string[] | undefined {
  const quotedMark = "\u{FFFD}";
  const parts = [""];
  let quoted = false;
  let commentDepth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (char === "\\" && (quoted || commentDepth > 0)) {
      // The next character is escaped: it neither ends nor starts anything.
      index += 1;
    } else if (quoted) {
      quoted = char !== '"';
    } else if (char === "(") {
      commentDepth += 1;
    } else if (commentDepth > 0) {
      commentDepth -= char === ")" ? 1 : 0;
      parts[parts.length - 1] += commentDepth === 0 ? " " : "";
    } else if (char === '"') {
      quoted = true;
      parts[parts.length - 1] += quotedMark;
    } else if (char === ")") {
      return undefined;
    } else if (char === ";") {
      parts.push("");
    } else {
      parts[parts.length - 1] += char;
    }
  }
  return quoted || commentDepth > 0
    ? undefined
    : parts.map((part) => part.replaceAll(/\s+/g, " ").trim().toLowerCase());
}

// What the receiving server found for DMARC: "pass" or another result, for a domain. Undefined when
// the header comes from another server, or when it can be understood in two ways.
function dmarcOf(value: string, authservId: string) {
  const [server, ...results] = partsOf(value) ?? [];
  // The name of the server may be followed by the version of the header, which is 1.
  if (server?.replace(/ 1$/, "") !== authservId.toLowerCase()) {
    return undefined;
  }
  const [dmarc, ...others] = results.filter((part) => /^dmarc\b/.test(part));
  const [result, ...properties] = dmarc?.split(" ") ?? [];
  const [headerFrom, ...otherFrom] = properties.filter((part) => part.startsWith("header.from="));
  if (others.length > 0 || otherFrom.length > 0 || headerFrom === undefined) {
    return undefined;
  }
  return {
    result: result?.slice("dmarc=".length),
    domain: headerFrom.slice("header.from=".length),
  };
}

export interface SenderCheck {
  trust: Trust;
  // True when our receiving server found that DMARC failed for the domain of the From address: the
  // address most likely belongs to someone else, who must not get any answer.
  forged: boolean;
}

const unverified: SenderCheck = { trust: "UNVERIFIED", forged: false };

// A sender is verified by two proofs, and one is not enough:
// 1. our receiving server found that DMARC passed for the domain of the From address. Only the first
//    Authentication-Results header counts, the one this server added: anyone can write such a header
//    in the email they send.
// 2. the domain of the From address signed the email (DKIM), which is checked here: nobody else has
//    its key, even someone who finds how to deceive the first proof.
// Undefined when the second proof cannot be checked now, such as while DNS is down: the check must
// be made again later.
export async function checkSender(
  {
    email,
    source,
    receivedAt,
  }: { email: Pick<ParsedEmail, "headers" | "from">; source: Uint8Array; receivedAt: Date },
  settings: TrustSettings,
): Promise<SenderCheck | undefined> {
  if (settings.trustAllSenders) {
    return { trust: "VERIFIED", forged: false };
  }
  const added = header(email, "authentication-results");
  if (settings.trustedAuthservId === undefined || added === undefined) {
    return unverified;
  }
  const dmarc = dmarcOf(added, settings.trustedAuthservId);
  // The server may keep the accents of a domain, or write it as in the DNS.
  const checked = usualDomain(dmarc?.domain ?? "");
  if (dmarc === undefined || checked === "" || checked !== usualDomain(domainOf(email.from))) {
    return unverified;
  }
  if (dmarc.result !== "pass") {
    return { trust: "UNVERIFIED", forged: dmarc.result === "fail" };
  }
  const signature = await checkSignature({
    source,
    address: email.from,
    receivedAt,
    dnsServers: settings.dnsServers,
  });
  if (signature === "unknown") {
    return undefined;
  }
  return signature === "valid" ? { trust: "VERIFIED", forged: false } : unverified;
}

// Robot addresses. The "no reply" ones are also recognized with a prefix, such as
// billing-noreply@example.com, which many services use.
const automaticSenders =
  /^((mailer-daemon|postmaster|bounces?)|([^@]*[._-])?(no-?reply|do-?not-?reply))(\+[^@]*)?@/i;

// Whether the email was sent by a program: an automatic reply, a mailing list or a bounce. The
// agent neither handles nor answers it, which also prevents loops of automatic replies (RFC 3834).
export function isAutomatic(email: ParsedEmail, ownAddress: string): boolean {
  const autoSubmitted = header(email, "auto-submitted")?.trim().toLowerCase();
  const precedence = header(email, "precedence")?.trim().toLowerCase();
  const fromList = email.headers.some((field) => field.key.toLowerCase().startsWith("list-"));
  return (
    (autoSubmitted !== undefined && autoSubmitted !== "no") ||
    precedence === "bulk" ||
    precedence === "junk" ||
    precedence === "list" ||
    fromList ||
    header(email, "return-path")?.trim() === "<>" ||
    automaticSenders.test(email.from) ||
    email.from === ownAddress.toLowerCase()
  );
}
