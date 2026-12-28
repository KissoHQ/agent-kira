import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import { modelEnds } from "../db/schema.ts";
import { listModelAlerts, type ModelEnd, saveModelEnd } from "./model-ends.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const zone = "Europe/Paris";
const noon = new Date("2027-01-12T12:00:00Z");
const hoursAfterNoon = (hours: number) => new Date(noon.getTime() + hours * 60 * 60 * 1000);

const save = (model: string, found: ModelEnd | undefined, hours = 0) =>
  saveModelEnd(getServerDatabase(), "CHAT", model, found, hoursAfterNoon(hours));
const alertsAt = (hours: number) => listModelAlerts(getAppDatabase(), zone, hoursAfterNoon(hours));
const known = async () =>
  (await getDatabase().select().from(modelEnds)).map(({ model, endsOn }) => [model, endsOn]);

describe("listModelAlerts", () => {
  it("tells the end of a model three days, two days and one day before, and at no other time", async () => {
    const told: unknown[] = [];
    // From the 9th to the 14th, with a check made each day.
    for (const hours of [-72, -48, -24, 0, 24, 48]) {
      // oxlint-disable-next-line no-await-in-loop -- one row, read after each check
      await save("gpt-old", { endsOn: "2027-01-14" }, hours);
      // oxlint-disable-next-line no-await-in-loop
      const [alert] = await alertsAt(hours);
      told.push(alert?.kind === "ENDS" ? alert.daysLeft : alert);
    }

    expect(told).toEqual([undefined, undefined, 3, 2, 1, undefined]);
  });

  it("counts the days on the calendar of the team, in any time zone Node.js knows", async () => {
    await save("gpt-old", { endsOn: "2027-01-14" });
    // Already the 13th in Paris, still the 12th in New York.
    const evening = new Date("2027-01-12T23:30:00Z");
    const daysLeft = async (timeZone: string) => {
      const [alert] = await listModelAlerts(getAppDatabase(), timeZone, evening);
      return alert?.kind === "ENDS" ? alert.daysLeft : undefined;
    };

    expect(await daysLeft(zone)).toBe(1);
    expect(await daysLeft("America/New_York")).toBe(2);
    expect(await daysLeft("+02:00")).toBe(1);
  });

  it("tells that a model could not be checked for two days, and since when", async () => {
    await save("gpt-new", { endsOn: null }, 0);
    await save("gpt-new", undefined, 24);
    expect(await alertsAt(47)).toEqual([]);
    await save("gpt-new", undefined, 48);
    expect(await alertsAt(49)).toEqual([
      { use: "CHAT", model: "gpt-new", kind: "UNCHECKED", since: noon.toISOString() },
    ]);

    await save("gpt-new", { endsOn: null }, 50);
    expect(await alertsAt(51)).toEqual([]);
  });
});

describe("saveModelEnd", () => {
  it("keeps the known day while the service cannot tell it, and forgets it with another model", async () => {
    await save("gpt-old", { endsOn: "2027-01-14" });
    // The check fails, then the service answers without saying anything about the end.
    await save("gpt-old", undefined);
    await save("gpt-old", { endsOn: undefined });
    expect(await known()).toEqual([["gpt-old", "2027-01-14"]]);

    await save("gpt-new", undefined);
    expect(await known()).toEqual([["gpt-new", null]]);
  });

  it("is only written by the server", async () => {
    await expect(
      saveModelEnd(getAppDatabase(), "CHAT", "gpt-old", { endsOn: null }),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
    expect(await getDatabase().select().from(modelEnds)).toEqual([]);
  });
});
