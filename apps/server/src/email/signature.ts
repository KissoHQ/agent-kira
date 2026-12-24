import { readInTurn, startReader } from "./process.ts";

// Whether the company of the sender signed the email (DKIM, RFC 6376):
// - "valid": its domain signed this sender and the whole text, and neither changed since;
// - "absent": no such signature, or a wrong one;
// - "unknown": the public key of the company could not be asked now, such as when DNS is down.
export type Signature = "valid" | "absent" | "unknown";

const timeLimitMs = 20_000;
const memoryMb = 128;

export interface SignatureCheck {
  source: Uint8Array;
  // Address of the sender, in its usual form (see address.ts).
  address: string;
  // When our receiving server got the email. A signature lasts a few days, a week for Gmail: it must
  // be valid then, and not when the email is read, such as after the agent was stopped for long.
  receivedAt: Date;
  // DNS servers to ask, by default those of the machine.
  dnsServers?: string[] | undefined;
}

// The program that checks the signature of one email.
const signatureReader = new URL("signature-process.ts", import.meta.url);

// Checks the signature in a process of its own: 25 MB of spaces keep the check busy for 9 seconds.
export function checkSignature(check: SignatureCheck, limitMs = timeLimitMs): Promise<Signature> {
  return readInTurn(() => checkApart(check, limitMs));
}

async function checkApart(check: SignatureCheck, limitMs: number): Promise<Signature> {
  let stopReader: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Signature>((resolve, reject) => {
      timer = setTimeout(() => {
        resolve("unknown");
      }, limitMs);
      stopReader = startReader(signatureReader, check, memoryMb, {
        onStep: resolve,
        onStopped: reject,
      });
    });
  } finally {
    clearTimeout(timer);
    await stopReader?.();
  }
}
