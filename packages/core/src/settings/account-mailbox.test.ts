import { expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../../test/database.ts";
import { accountMailbox } from "../db/schema.ts";
import { forgetAccountMailbox, openAccountMailbox, saveAccountMailbox } from "./account-mailbox.ts";
import { createSealer } from "./seal.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const sealer = createSealer("s".repeat(32));
const mailbox = {
  address: "comptes@exemple.fr",
  smtpHost: "smtp.exemple.fr",
  password: "mot-de-passe",
};

it("is kept, replaced, then given back to the installation", async () => {
  const db = getAppDatabase();
  expect(await openAccountMailbox(db, sealer)).toBeUndefined();

  await saveAccountMailbox(db, sealer, mailbox);
  await saveAccountMailbox(db, sealer, { ...mailbox, password: "autre" });
  expect(await openAccountMailbox(db, sealer)).toEqual({
    kind: "ACCOUNT",
    updatedAt: expect.any(Date),
    mailbox: { ...mailbox, password: "autre" },
  });
  expect(JSON.stringify(await getDatabase().select().from(accountMailbox))).not.toContain("autre");

  await forgetAccountMailbox(db);
  expect(await openAccountMailbox(db, sealer)).toBeUndefined();
});

it("does not give its password to another mail server", async () => {
  const db = getAppDatabase();
  await saveAccountMailbox(db, sealer, mailbox);
  await db
    .update(accountMailbox)
    .set({ options: { address: mailbox.address, smtpHost: "smtp.evil.example" } });

  expect((await openAccountMailbox(db, sealer))?.kind).toBe("UNREADABLE");
});
