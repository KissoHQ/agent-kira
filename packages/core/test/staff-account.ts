import type { Database } from "../src/db/client.ts";
import { saveStaffAccount, type StaffAccountInput } from "../src/staff/accounts.ts";

// Saves an account that the test expects to be accepted, and gives its contact.
export async function staffAccount(db: Database, input: StaffAccountInput): Promise<string> {
  const saved = await saveStaffAccount(db, input);
  if (!saved.ok) {
    throw new Error(`The account was refused: ${saved.error}`);
  }
  return saved.value;
}
