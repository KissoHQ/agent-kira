import type { Readable } from "node:stream";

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

export interface SenderOutcome {
  // Undefined when the check cannot be made now, such as while DNS is down: it must be made again
  // later.
  sender: SenderCheck | undefined;
  // Why the sender is not verified, for the log. Nothing of the email but the domain of the sender.
  because?: string;
}

// One way to write the addresses that lead to the same mailbox: without what follows a "+" and, at
// Gmail, without dots.
function mailboxOf(address: string): string {
  const untagged = address.toLowerCase().replace(/\+[^@]*(?=@)/, "");
  return /@g(?:oogle)?mail\.com$/.test(untagged)
    ? `${untagged.slice(0, untagged.indexOf("@")).replaceAll(".", "")}@gmail.com`
    : untagged;
}

// How mail programs start the subject of the answer they send while a person is away. It repeats the
// subject of the email it answers, and the company may not sign the field that says it is automatic:
// someone else could write the subject, then remove this field.
const automaticSubject =
  /^\s*(automatic reply|auto-?reply|automatic answer|out of office|r[ée]ponse automatique|absence du bureau|automatische antwort|respuesta autom[áa]tica|risposta automatica|resposta autom[áa]tica|automatisch antwoord)\s*:/iu;

const unverified = (because: string): SenderOutcome => ({
  sender: { trust: "UNVERIFIED", forged: false },
  because,
});

// A sender is verified by two proofs, and one is not enough:
// 1. our receiving server found that DMARC passed for the domain of the From address. Only the first
//    Authentication-Results header counts, the one this server added: anyone can write such a header
//    in the email they send.
// 2. the domain of the From address signed the email (DKIM), which is checked here: nobody else has
//    its key, even someone who finds how to deceive the first proof. What the agent reads must be
//    signed, and the email written to the agent when the signature says to whom.
export async function checkSender(
  {
    email,
    source,
    openWhole,
    receivedAt,
    ownAddresses,
  }: {
    email: Pick<ParsedEmail, "headers" | "from" | "subject">;
    source: Uint8Array;
    // Gives the whole email when the source is only its beginning.
    openWhole?: (() => Promise<Readable>) | undefined;
    receivedAt: Date;
    // The addresses that lead to the mailbox of the agent.
    ownAddresses: string[];
  },
  settings: TrustSettings,
): Promise<SenderOutcome> {
  if (settings.trustAllSenders) {
    return { sender: { trust: "VERIFIED", forged: false } };
  }
  const added = header(email, "authentication-results");
  if (settings.trustedAuthservId === undefined || added === undefined) {
    return unverified("no mail server is trusted to check it, or it wrote no result");
  }
  const dmarc = dmarcOf(added, settings.trustedAuthservId);
  // The server may keep the accents of a domain, or write it as in the DNS.
  const checked = usualDomain(dmarc?.domain ?? "");
  if (dmarc === undefined || checked === "" || checked !== usualDomain(domainOf(email.from))) {
    return unverified("the trusted mail server gave no clear DMARC result for its domain");
  }
  if (dmarc.result !== "pass") {
    return {
      sender: { trust: "UNVERIFIED", forged: dmarc.result === "fail" },
      because: "DMARC did not pass for its domain",
    };
  }
  if (automaticSubject.test(email.subject ?? "")) {
    return unverified("its subject is the one of an automatic answer");
  }
  const signature = await checkSignature({
    source,
    openWhole,
    address: email.from,
    receivedAt,
    dnsServers: settings.dnsServers,
  });
  if (signature.status !== "valid") {
    return signature.status === "unknown"
      ? { sender: undefined, because: signature.because }
      : unverified(signature.because);
  }
  const own = new Set(ownAddresses.map(mailboxOf));
  const isForAgent = signature.recipients?.some((address) => own.has(mailboxOf(address)));
  // An email that the person wrote to someone else, who sends it to the agent.
  return isForAgent === false
    ? unverified(
        "its signature says it was written to other people, or the agent is only in copy: an address that forwards to the agent must be added to its project",
      )
    : { sender: { trust: "VERIFIED", forged: false } };
}

// Robot addresses. The "no reply" ones are also recognized with a prefix, such as
// billing-noreply@example.com, which many services use.
const automaticSenders =
  /^((mailer-daemon|postmaster|bounces?)|([^@]*[._-])?(no-?reply|do-?not-?reply))(\+[^@]*)?@/i;

// Whether the email was sent by a program: an automatic reply, a mailing list or a bounce. The
// agent neither handles nor answers it, which also prevents loops of automatic replies (RFC 3834).
export function isAutomatic(
  email: Pick<ParsedEmail, "headers" | "from">,
  ownAddress: string,
): boolean {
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
