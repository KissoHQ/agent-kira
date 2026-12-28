import { z } from "zod";

import type { Database } from "../db/client.ts";
import { accountMailbox } from "../db/schema.ts";
import {
  emailAccountInput,
  type EmailKeys,
  type EmailOptions,
  openKeys,
  sealingContext,
} from "./channels.ts";
import type { Sealer } from "./seal.ts";

const context = "ACCOUNT_MAILBOX";
const mailboxOptions = z.object({ address: z.email(), smtpHost: z.string().min(1) });
const mailboxKeys = z.object({ password: z.string().min(1) });

export type AccountMailbox = Pick<EmailOptions, "address" | "smtpHost"> & EmailKeys;

// What an administrator gives. This mailbox only sends: nobody has to know its reading server.
export const accountMailboxInput = z
  .record(z.string(), z.unknown())
  .transform((form): unknown => ({ ...form, imapHost: form.smtpHost }))
  .pipe(emailAccountInput)
  .transform(({ options, keys }): AccountMailbox => ({
    address: options.address,
    smtpHost: options.smtpHost,
    ...keys,
  }));

export type OpenedMailbox =
  | { kind: "ACCOUNT"; updatedAt: Date; mailbox: AccountMailbox }
  | { kind: "UNREADABLE"; updatedAt: Date };

export async function saveAccountMailbox(
  db: Database,
  sealer: Sealer,
  { address, smtpHost, password }: AccountMailbox,
): Promise<void> {
  const options = { address, smtpHost };
  await write(
    db,
    options,
    sealer.seal(JSON.stringify({ password }), sealingContext(context, options)),
  );
}

// The password is erased, and the mailbox of the installation is used again.
export async function forgetAccountMailbox(db: Database): Promise<void> {
  await write(db, {}, null);
}

async function write(db: Database, options: object, sealedKeys: string | null): Promise<void> {
  const values = { options, sealedKeys, updatedAt: new Date() };
  await db
    .insert(accountMailbox)
    .values(values)
    .onConflictDoUpdate({ target: accountMailbox.id, set: values });
}

// Undefined when the mailbox of the installation is the one to use.
export async function openAccountMailbox(
  db: Database,
  sealer: Sealer | undefined,
): Promise<OpenedMailbox | undefined> {
  const [row] = await db.select().from(accountMailbox);
  if (row === undefined || row.sealedKeys === null) {
    return undefined;
  }
  const { updatedAt, sealedKeys } = row;
  const { data } = mailboxOptions.safeParse(row.options);
  const keys = data && openKeys(sealer, sealedKeys, sealingContext(context, data), mailboxKeys);
  return data === undefined || keys === undefined
    ? { kind: "UNREADABLE", updatedAt }
    : { kind: "ACCOUNT", updatedAt, mailbox: { ...data, ...keys } };
}
