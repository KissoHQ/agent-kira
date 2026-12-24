import { Resolver } from "node:dns/promises";

import { dkimVerify } from "mailauth/lib/dkim/verify";
import { z } from "zod";

import { usualAddress, usualDomain } from "./address.ts";
import { headerProblem } from "./header-block.ts";
import type { Signature } from "./signature.ts";

// Runs in a process of its own, started by checkSignature for one email.

// Signatures checked at most: a real email has one or two, and each one costs a DNS question.
const maxSignatures = 5;
const dnsTimeoutMs = 3000;
const dnsTries = 2;

const checkSchema = z.object({
  source: z.instanceof(Uint8Array),
  // False when the source is only the beginning: the whole email then comes on the standard input.
  isWhole: z.boolean(),
  address: z.string(),
  receivedAt: z.date(),
  dnsServers: z.array(z.string()).optional(),
});

const absent = (because: string): Signature => ({ status: "absent", because });

// The domain of the address, or a parent of it, which is the same organization. A domain below it
// is not enough: companies lend those to other services, such as for newsletters.
function speaksFor(signingDomain: string | undefined, domain: string): boolean {
  const signer = usualDomain(signingDomain ?? "");
  return signer !== "" && (signer === domain || domain.endsWith(`.${signer}`));
}

// Asks for the public keys of the domain of the sender only. The others would not verify them, and
// anyone can sign with a domain whose DNS server never answers.
function keysFor(domain: string, dnsServers: string[] | undefined) {
  const dns = new Resolver({ timeout: dnsTimeoutMs, tries: dnsTries });
  if (dnsServers !== undefined) {
    dns.setServers(dnsServers);
  }
  return async (name: string) => {
    const signingDomain = name.slice(name.indexOf("._domainkey.") + "._domainkey.".length);
    if (!speaksFor(signingDomain, domain)) {
      throw Object.assign(new Error("Not the domain of the sender"), { code: "ENOTFOUND" });
    }
    return dns.resolveTxt(name);
  };
}

async function read(data: unknown): Promise<Signature> {
  const { source, isWhole, address, receivedAt, dnsServers } = checkSchema.parse(data);
  const problem = headerProblem(source);
  if (problem !== undefined) {
    return absent(problem);
  }
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const whole = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  const email = await dkimVerify(isWhole ? whole : process.stdin, {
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
  const passed = own.filter(({ status }) => status.result === "pass");
  if (passed.length === 0) {
    const reasons = own.map(({ status }) => `${status.result} ${status.comment || ""}`.trim());
    const isTemporary = own.some(({ status }) => status.result === "temperror");
    return {
      status: isTemporary ? "unknown" : "absent",
      because: `the signature of ${domain} gave: ${reasons.join(", ")}`,
    };
  }
  // A signature names what it covers: without the subject, or with only the beginning of the text,
  // anyone could write the rest.
  const hasSubject = email.headers?.parsed.some(({ key }) => key === "subject") !== false;
  const coversAll = passed.some(
    ({ signingHeaders, canonBodyLength, canonBodyLengthTotal }) =>
      canonBodyLength === canonBodyLengthTotal &&
      (!hasSubject ||
        signingHeaders?.keys
          .toLowerCase()
          .split(/\s*:\s*/)
          .includes("subject")),
  );
  return coversAll
    ? { status: "valid" }
    : absent(`the signature of ${domain} covers only a part of it`);
}

process.once("message", async (data) => {
  process.send?.(await read(data));
});
