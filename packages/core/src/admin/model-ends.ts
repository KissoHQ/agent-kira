import { asc, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { modelEnds } from "../db/schema.ts";

export type ModelUse = (typeof modelEnds.$inferSelect)["use"];

// The administrators are told on these last days only, as the team asked: three days before, two days
// before, and the day before.
const announcedDays = 3;
const dayMs = 24 * 60 * 60 * 1000;
// A check that fails is made again every hour: after this long, a person has to look.
const uncheckedMs = 2 * dayMs;

// What the service told about the end of a model. The day it stops, null when it announced none, or
// undefined when it does not say, as some services never do.
export interface ModelEnd {
  endsOn: string | null | undefined;
}

// Keeps what a check found. `undefined` when it failed: the day known about the same model stays, and so
// does the time since which nothing could be checked.
export async function saveModelEnd(
  db: Database,
  use: ModelUse,
  model: string,
  found: ModelEnd | undefined,
  now = new Date(),
): Promise<void> {
  const isSameModel = sql`${modelEnds.model} = excluded.model`;
  const known = sql`case when ${isSameModel} then ${modelEnds.endsOn} end`;
  const lastCheck = sql`case when ${isSameModel} then ${modelEnds.updatedAt} else excluded.updated_at end`;
  await db
    .insert(modelEnds)
    .values({ use, model, endsOn: found?.endsOn ?? null, updatedAt: now })
    .onConflictDoUpdate({
      target: modelEnds.use,
      set: {
        model,
        endsOn: found?.endsOn === undefined ? known : found.endsOn,
        updatedAt: found === undefined ? lastCheck : now,
      },
    });
}

interface OfModel {
  use: ModelUse;
  model: string;
}

export type ModelAlert =
  // The day the service stops the model, such as 2027-01-14.
  | (OfModel & { kind: "ENDS"; endsOn: string; daysLeft: number })
  // The service could not be asked since this time.
  | (OfModel & { kind: "UNCHECKED"; since: string });

// What the administrators must know about the models in use: those that stop within the announced days,
// on the calendar of the team, and those whose end could not be checked for two days.
export async function listModelAlerts(
  db: Database,
  timeZone: string,
  now = new Date(),
): Promise<ModelAlert[]> {
  const rows = await db.select().from(modelEnds).orderBy(asc(modelEnds.use));
  // Counted here and not by PostgreSQL, which does not know every time zone Node.js accepts. Swedish
  // writes a day as the standard does: 2027-01-14.
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone }).format(now);
  return rows.flatMap(({ use, model, endsOn, updatedAt }): ModelAlert[] => {
    const daysLeft = endsOn === null ? 0 : (Date.parse(endsOn) - Date.parse(today)) / dayMs;
    if (endsOn !== null && daysLeft >= 1 && daysLeft <= announcedDays) {
      return [{ use, model, kind: "ENDS", endsOn, daysLeft }];
    }
    return now.getTime() - updatedAt.getTime() > uncheckedMs
      ? [{ use, model, kind: "UNCHECKED", since: updatedAt.toISOString() }]
      : [];
  });
}
