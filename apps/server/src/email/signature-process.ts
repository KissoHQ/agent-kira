import { Resolver } from "node:dns/promises";
import { setTimeout as wait } from "node:timers/promises";

import { dkimVerify } from "mailauth/lib/dkim/verify";
import { addressParser } from "postal-mime";
import { z } from "zod";

import { addressIn, usualAddress, usualDomain } from "./address.ts";
import { type HeaderBlock, readHeaders } from "./header-block.ts";
import type { Signature } from "./signature.ts";
import { withoutUnsignedBlanks } from "./unsigned-blanks.ts";
import { isReadAsSigned } from "./unsigned-type.ts";

// Runs in a process of its own, started by checkSignature for one email.

// Signatures checked at most: a real email has one or two, and each one costs a DNS question.
const maxSignatures = 5;
const dnsTimeoutMs = 2000;
const dnsTries = 2;
// For all the keys of an email: the next emails wait meanwhile, and anyone can sign with a domain
// whose DNS server never answers.
const dnsTotalMs = 5000;
// An email that took longer to arrive was most likely kept, and sent again by someone else.
const maxAgeMs = 7 * 24 * 60 * 60 * 1000;

const checkSchema = z.object({
  source: z.instanceof(Uint8Array),
  // False when the source is only the beginning: the whole email then comes on the standard input.
  isWhole: z.boolean(),
  address: z.string(),
  receivedAt: z.date(),
  dnsServers: z.array(z.string()).optional(),
});

type DkimResult = Awaited<ReturnType<typeof dkimVerify>>["results"][number];

const absent = (because: string): Signature => ({ status: "absent", because });

// The domain of the address, or a parent of it, which is the same organization. A domain below it
// is not enough: companies lend those to other services, such as for newsletters.
function speaksFor(signingDomain: string | undefined, domain: string): boolean {
  const signer = usualDomain(signingDomain ?? "");
  return signer !== "" && (signer === domain || domain.endsWith(`.${signer}`));
}

const dnsError = (code: string) => Object.assign(new Error(code), { code });

// Asks for the public keys of the domain of the sender only: the others would not verify them.
function keysFor(domain: string, dnsServers: string[] | undefined) {
  const dns = new Resolver({ timeout: dnsTimeoutMs, tries: dnsTries });
  if (dnsServers !== undefined) {
    dns.setServers(dnsServers);
  }
  // Counted from the first question, which comes once the whole email is read: that can take longer.
  let outOfTime: Promise<never> | undefined;
  return async (name: string) => {
    const signingDomain = name.slice(name.indexOf("._domainkey.") + "._domainkey.".length);
    if (!speaksFor(signingDomain, domain)) {
      throw dnsError("ENOTFOUND");
    }
    outOfTime ??= wait(dnsTotalMs, undefined, { ref: false }).then(() => {
      throw dnsError("ETIMEOUT");
    });
    return Promise.race([dns.resolveTxt(name), outOfTime]);
  };
}

// The names of the fields that a signature covers (its "h=" tag), also those that the email does not
// have: they are signed as absent. The library gives them in what it checked, which ends with the
// signature itself.
function signedFields({ signingHeaders }: DkimResult): Set<string> {
  const checked = Buffer.from(signingHeaders?.canonicalizedHeader ?? "", "base64").toString(
    "latin1",
  );
  // At the start of a line: the list can name this field too.
  const own = checked.slice(checked.toLowerCase().lastIndexOf("\ndkim-signature:") + 1);
  const names = /[:;]\s*h\s*=([^;]*)/i.exec(own)?.[1] ?? "";
  return new Set(names.toLowerCase().replaceAll(/\s/g, "").split(":"));
}

// When the email was signed, or written when the signature does not say it.
function signingTime(signature: DkimResult, fields: HeaderBlock["fields"]): number {
  const written = signedFields(signature).has("date") ? fields.get("date") : undefined;
  return Date.parse(signature.signTime ?? written ?? "");
}

// The people the company signed that the email is for, or undefined when it did not sign it. Nobody
// when it signed that the email names no one, such as with everyone in blind copy.
function signedRecipients(fields: HeaderBlock["fields"], signed: Set<string>) {
  const lists = ["to", "cc"].filter((name) => signed.has(name)).map((name) => fields.get(name));
  return lists.length === 0
    ? undefined
    : lists
        .flatMap((list) => addressParser(list ?? "", { flatten: true }))
        .map((recipient) => addressIn(recipient, recipient.name))
        .filter((address) => address !== "");
}

// Why a right signature does not prove what the agent reads. Whatever it does not cover, someone
// who holds the email could have written.
function weaknessOf(
  signature: DkimResult,
  headers: HeaderBlock,
  source: Buffer,
  receivedAt: Date,
): string | undefined {
  const signed = signedFields(signature);
  if (signature.canonBodyLength !== signature.canonBodyLengthTotal) {
    return "covers only the beginning of its text";
  }
  if (headers.fields.has("subject") && !signed.has("subject")) {
    return "does not cover its subject";
  }
  if (!isReadAsSigned(withoutUnsignedBlanks(source, headers, 1), headers, signed)) {
    return "does not cover its type, which does not agree with its text";
  }
  // Not a number without a date that can be read.
  const age = receivedAt.getTime() - signingTime(signature, headers.fields);
  return age <= maxAgeMs ? undefined : "has no recent date";
}

async function read(data: unknown): Promise<Signature> {
  const { source: bytes, isWhole, address, receivedAt, dnsServers } = checkSchema.parse(data);
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headers = readHeaders(source);
  if ("problem" in headers) {
    return absent(headers.problem);
  }
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const email = await dkimVerify(isWhole ? source : process.stdin, {
    resolver: keysFor(domain, dnsServers),
    strict: true,
    curTime: receivedAt,
    maxSignatures,
  });
  // One sender, the same one as the rest of the server read. A name with a comma and no quotes, such
  // as `Dupont, Jean <jean@acme.example>`, breaks the rules without any doubt on the address ("lax").
  const [sender, ...others] = email.headerFrom;
  if (
    email.fromFields !== 1 ||
    email.fromSyntax === "invalid" ||
    others.length > 0 ||
    usualAddress(sender ?? "") !== address
  ) {
    return absent("its From field can be read in several ways");
  }
  const own = email.results.filter((signature) => speaksFor(signature.signingDomain, domain));
  if (own.length === 0) {
    return absent(`${domain} did not sign it`);
  }
  // A domain that only tries its signature asks not to rely on it (RFC 6376, 3.6.1).
  const passed = own.filter(({ status }) => status.result === "pass" && status.testing !== true);
  const weaknesses = passed.map((signature) => ({
    signature,
    weakness: weaknessOf(signature, headers, source, receivedAt),
  }));
  const strong = weaknesses.find(({ weakness }) => weakness === undefined);
  if (strong !== undefined) {
    const recipients = signedRecipients(headers.fields, signedFields(strong.signature));
    return { status: "valid", recipients };
  }
  const isTemporary = own.some(({ status }) => status.result === "temperror");
  const reasons = [
    ...weaknesses.map(({ weakness }) => weakness),
    ...own
      .filter((signature) => !passed.includes(signature))
      .map(({ status }) =>
        `gave ${status.testing ? "a test" : status.result} ${status.comment || ""}`.trim(),
      ),
  ];
  return {
    status: isTemporary ? "unknown" : "absent",
    because: `the signature of ${domain} ${reasons.join(", ")}`,
  };
}

process.once("message", async (data) => {
  process.send?.(await read(data));
});
