import { asc, sql } from "drizzle-orm";

import type { Database } from "../db/client.ts";
import { modelEnds } from "../db/schema.ts";

export type ModelUse = (typeof modelEnds.$inferSelect)["use"];

// The administrators are told on these last days only, as the team asked: three days before, two days
// before, and the day before.
const announcedDays = 3;

// Keeps the day the service will stop a model, or null when it announced none. `undefined` when the
// service could not tell: what is known about the same model stays.
export async function saveModelEnd(
  db: Database,
  use: ModelUse,
  model: string,
  endsOn: string | null | undefined,
): Promise<void> {
  const known = sql`case when ${modelEnds.model} = excluded.model then ${modelEnds.endsOn} end`;
  await db
    .insert(modelEnds)
    .values({ use, model, endsOn: endsOn ?? null })
    .onConflictDoUpdate({
      target: modelEnds.use,
      set: { model, endsOn: endsOn === undefined ? known : endsOn, updatedAt: new Date() },
    });
}

export interface EndingModel {
  use: ModelUse;
  model: string;
  // The day the service stops it, such as 2027-01-14.
  endsOn: string;
  daysLeft: number;
}

// The models in use that stop within the announced days, on the calendar of the team.
export async function listEndingModels(db: Database, timeZone: string): Promise<EndingModel[]> {
  const daysLeft = sql<number>`${modelEnds.endsOn} - (now() at time zone ${timeZone})::date`;
  const rows = await db
    .select({
      use: modelEnds.use,
      model: modelEnds.model,
      endsOn: modelEnds.endsOn,
      daysLeft: daysLeft.mapWith(Number),
    })
    .from(modelEnds)
    .where(sql`${daysLeft} between 1 and ${announcedDays}`)
    .orderBy(asc(modelEnds.use));
  return rows.flatMap(({ endsOn, ...row }) => (endsOn === null ? [] : [{ ...row, endsOn }]));
}
