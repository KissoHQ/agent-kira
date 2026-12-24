import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";

import { requests } from "../db/schema.ts";
import type { Actor } from "./turn.ts";

// The single access rule, applied to every read and write: a contact reaches the requests they made
// and, on Slack only, those of the projects they work on (see Reach). Anyone else reaches none.
export function visibleRequests(actor: Actor): SQL {
  if (actor.kind === "anonymous") {
    return sql`false`;
  }
  const own = eq(requests.requesterContactId, actor.contactId);
  if (actor.reach === "OWN") {
    return own;
  }
  // Without a project, inArray matches nothing.
  const ofProjects = inArray(requests.projectId, actor.projectIds);
  const reached = actor.reach === "PROJECTS" ? or(own, ofProjects) : and(own, ofProjects);
  return reached ?? sql`false`;
}

export function worksOnProject(actor: Actor, projectId: string): boolean {
  return actor.kind === "contact" && actor.projectIds.includes(projectId);
}
