import type { Readable } from "node:stream";

import { readInTurn, startReader } from "./process.ts";

// Whether the company of the sender signed the email (DKIM, RFC 6376):
// - "valid": its domain signed this sender and what the agent reads, and nothing changed since;
// - "absent": no such signature, or a wrong one;
// - "unknown": it could not be checked now, such as when DNS is down.
export type Signature =
  // The people the email is for, when the company signed them too.
  | { status: "valid"; recipients?: string[] | undefined }
  // The reason is for the log, and holds nothing of the email but the domain of the sender.
  | { status: "absent" | "unknown"; because: string };

export interface SignatureCheck {
  source: Uint8Array;
  // Gives the whole email when the source is only its beginning: a signature covers every byte.
  openWhole?: (() => Promise<Readable>) | undefined;
  // Address of the sender, in its usual form (see address.ts).
  address: string;
  // When our receiving server got the email. A signature lasts a few days, a week for Gmail: it must
  // be valid then, and not when the email is read, such as after the agent was stopped for long.
  receivedAt: Date;
  // DNS servers to ask, by default those of the machine.
  dnsServers?: string[] | undefined;
}

export interface SignatureLimits {
  checkMs: number;
  // For an email that must be read again whole from the mailbox.
  wholeCheckMs: number;
}

const defaultLimits: SignatureLimits = { checkMs: 20_000, wholeCheckMs: 60_000 };
const memoryMb = 128;

// The program that checks the signature of one email.
const signatureReader = new URL("signature-process.ts", import.meta.url);

// Checks the signature in a process of its own: 25 MB of spaces keep the check busy for 9 seconds.
export function checkSignature(
  check: SignatureCheck,
  limits: Partial<SignatureLimits> = {},
  program = signatureReader,
): Promise<Signature> {
  return readInTurn(() => checkApart(check, { ...defaultLimits, ...limits }, program));
}

async function checkApart(
  { openWhole, ...check }: SignatureCheck,
  limits: SignatureLimits,
  program: URL,
): Promise<Signature> {
  const limitMs = openWhole === undefined ? limits.checkMs : limits.wholeCheckMs;
  let isOver = false;
  let whole: Readable | undefined;
  let stopReader: (() => Promise<void>) | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<Signature>((resolve, reject) => {
      timer = setTimeout(() => {
        resolve({ status: "unknown", because: `the check took more than ${limitMs} ms` });
      }, limitMs);
      const start = async () => {
        whole = await openWhole?.();
        // The mailbox answered after the time limit: nobody waits for the check any more.
        if (isOver) {
          whole?.destroy();
          return;
        }
        const data = { ...check, isWhole: whole === undefined };
        const listener = { onStep: resolve, onStopped: reject, onNotStarted: reject };
        stopReader = startReader(program, data, memoryMb, listener, whole);
      };
      start().catch(reject);
    });
  } finally {
    isOver = true;
    clearTimeout(timer);
    await stopReader?.();
    whole?.destroy();
  }
}
