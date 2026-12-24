import { Resolver } from "node:dns/promises";

import { dkimVerify } from "mailauth/lib/dkim/verify";
import { z } from "zod";

import { usualAddress } from "./address.ts";
import type { Signature } from "./signature.ts";

// Runs in a process of its own, started by checkSignature for one email.

// Signatures checked at most: a real email has one or two, and each one costs a DNS question.
const maxSignatures = 5;
const dnsTimeoutMs = 3000;
const dnsTries = 2;

const checkSchema = z.object({
  source: z.instanceof(Uint8Array),
  address: z.string(),
  receivedAt: z.date(),
  dnsServers: z.array(z.string()).optional(),
});

// The domain of the address, or a parent of it, which is the same organization. A domain below it
// is not enough: companies lend those to other services, such as for newsletters.
function speaksFor(signingDomain: string | undefined, domain: string): boolean {
  const signer = signingDomain?.toLowerCase();
  return signer !== undefined && (signer === domain || domain.endsWith(`.${signer}`));
}

async function read(data: unknown): Promise<Signature> {
  const { source, address, receivedAt, dnsServers } = checkSchema.parse(data);
  const dns = new Resolver({ timeout: dnsTimeoutMs, tries: dnsTries });
  if (dnsServers !== undefined) {
    dns.setServers(dnsServers);
  }
  const email = await dkimVerify(Buffer.from(source.buffer, source.byteOffset, source.byteLength), {
    // Only the public keys of the signatures are asked, as text records.
    resolver: (name) => dns.resolveTxt(name),
    strict: true,
    curTime: receivedAt,
    maxSignatures,
  });
  // One sender, written without ambiguity, and the same one as the rest of the server read.
  const [sender, ...others] = email.headerFrom;
  if (
    email.fromFields !== 1 ||
    email.fromSyntax !== "valid" ||
    others.length > 0 ||
    usualAddress(sender ?? "") !== address
  ) {
    return "absent";
  }
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const own = email.results.filter((signature) => speaksFor(signature.signingDomain, domain));
  // A signature may cover only the beginning of the text, and let anyone add to it.
  if (
    own.some(
      ({ status, canonBodyLengthLimited }) =>
        status.result === "pass" && canonBodyLengthLimited !== true,
    )
  ) {
    return "valid";
  }
  return own.some(({ status }) => status.result === "temperror") ? "unknown" : "absent";
}

process.once("message", async (data) => {
  process.send?.(await read(data));
});
