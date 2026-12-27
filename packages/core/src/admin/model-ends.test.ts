import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { modelEnds } from "../db/schema.ts";
import { listEndingModels, saveModelEnd } from "./model-ends.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const zone = "Europe/Paris";

// The calendar day of the team, this many days from now.
async function dayIn(days: number): Promise<string> {
  const { rows } = await getDatabase().execute<{ day: string }>(
    sql`select ((now() at time zone ${zone})::date + ${days}::int)::text as day`,
  );
  return rows[0]?.day ?? "";
}

describe("listEndingModels", () => {
  it("tells the end of a model three days, two days and one day before, and at no other time", async () => {
    const told: (number | undefined)[] = [];
    for (const days of [30, 4, 3, 2, 1, 0, -1]) {
      // oxlint-disable-next-line no-await-in-loop -- one row, read after each change
      await saveModelEnd(getServerDatabase(), "CHAT", "gpt-old", await dayIn(days));
      // oxlint-disable-next-line no-await-in-loop
      const [ending] = await listEndingModels(getAppDatabase(), zone);
      told.push(ending?.daysLeft);
    }

    expect(told).toEqual([undefined, undefined, 3, 2, 1, undefined, undefined]);
  });

  it("tells nothing when the service announced no end", async () => {
    await saveModelEnd(getServerDatabase(), "CHAT", "gpt-new", null);

    expect(await listEndingModels(getAppDatabase(), zone)).toEqual([]);
  });
});

describe("saveModelEnd", () => {
  it("keeps the known day while the service cannot tell, and forgets it with another model", async () => {
    const endsOn = await dayIn(2);
    await saveModelEnd(getServerDatabase(), "CHAT", "gpt-old", endsOn);
    await saveModelEnd(getServerDatabase(), "EMBEDDING", "embedding-new", null);

    await saveModelEnd(getServerDatabase(), "CHAT", "gpt-old", undefined);
    expect(await listEndingModels(getAppDatabase(), zone)).toEqual([
      { use: "CHAT", model: "gpt-old", endsOn, daysLeft: 2 },
    ]);

    await saveModelEnd(getServerDatabase(), "CHAT", "gpt-new", undefined);
    expect(await listEndingModels(getAppDatabase(), zone)).toEqual([]);
  });

  it("is only written by the server", async () => {
    await expect(saveModelEnd(getAppDatabase(), "CHAT", "gpt-old", null)).rejects.toMatchObject({
      cause: { code: "42501" },
    });
    expect(await getDatabase().select().from(modelEnds)).toEqual([]);
  });
});
