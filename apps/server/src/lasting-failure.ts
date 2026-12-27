import { type Database, isRefusedData, pingDatabase } from "@request-agent/core";

// Failures of one piece of work while the database answers. After that the work itself is the cause,
// and it must not keep its place before the others.
export const maxFailures = 3;

// Tells, at each failure of the same work, whether trying again is useless: at once when the database
// refuses a value, and after a few failures otherwise. While the database is down, it never is.
export function createFailureCheck(db: Database): (error: unknown) => Promise<boolean> {
  let failures = 0;
  return async (error) => {
    if (isRefusedData(error)) {
      return true;
    }
    failures += (await pingDatabase(db)) ? 1 : 0;
    return failures >= maxFailures;
  };
}
