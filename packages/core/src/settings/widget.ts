import { randomBytes } from "node:crypto";

import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "../db/client.ts";
import { projectChannels, projects, widgetKeys, widgetSites } from "../db/schema.ts";
import { fail, type Result, succeed } from "../requests/views.ts";
import type { Sealer } from "./seal.ts";

const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

// The name of a site as browsers write it, or the address of a server. An address accepts more, such as
// a comma between two sites pasted together or a star, that no browser ever tells.
const siteHost = /^([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

// People paste the address of a page: only its origin counts, as the browser tells it.
const siteOrigin = z
  .url({ protocol: /^https?$/, abort: true })
  .max(500)
  .transform((value) => new URL(value))
  .refine(
    ({ protocol, hostname }) =>
      localHosts.has(hostname) || (protocol === "https:" && siteHost.test(hostname)),
  )
  .transform((url) => url.origin);

export const widgetSiteInput = z.object({ projectId: z.uuid(), origin: siteOrigin });
export type WidgetSiteInput = z.output<typeof widgetSiteInput>;

export interface WidgetSiteRow {
  id: string;
  origin: string;
  projectId: string;
  projectKey: string;
  // Whether the application of the project has a key to tell who is signed in.
  hasKey: boolean;
}

export async function listWidgetSites(db: Database): Promise<WidgetSiteRow[]> {
  const rows = await db
    .select({
      id: widgetSites.id,
      origin: widgetSites.origin,
      projectId: projects.id,
      projectKey: projects.key,
      keyOf: widgetKeys.projectId,
    })
    .from(widgetSites)
    .innerJoin(projects, eq(projects.id, widgetSites.projectId))
    .leftJoin(widgetKeys, eq(widgetKeys.projectId, widgetSites.projectId))
    .orderBy(asc(projects.key), asc(widgetSites.origin));
  return rows.map(({ id, origin, projectId, projectKey, keyOf }) => ({
    id,
    origin,
    projectId,
    projectKey,
    hasKey: keyOf !== null,
  }));
}

// Lets a site show the widget, and makes its messages lead to the project.
export async function addWidgetSite(
  db: Database,
  { projectId, origin }: WidgetSiteInput,
): Promise<Result<string, "ALREADY_LINKED" | "UNKNOWN_PROJECT">> {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ key: projects.key })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
    if (project === undefined) {
      return fail("UNKNOWN_PROJECT");
    }
    const [site] = await tx
      .insert(widgetSites)
      .values({ projectId, origin })
      .onConflictDoNothing()
      .returning({ id: widgetSites.id });
    if (site === undefined) {
      return fail("ALREADY_LINKED");
    }
    // Often there already, from another site of the project.
    await tx
      .insert(projectChannels)
      .values({ projectId, channel: "WIDGET", externalId: project.key })
      .onConflictDoNothing();
    return succeed(site.id);
  });
}

export async function removeWidgetSite(
  db: Database,
  id: string,
): Promise<Result<string, "NOT_FOUND">> {
  const [removed] = await db
    .delete(widgetSites)
    .where(eq(widgetSites.id, id))
    .returning({ origin: widgetSites.origin });
  return removed === undefined ? fail("NOT_FOUND") : succeed(removed.origin);
}

const keyContext = (projectId: string) => `WIDGET ${projectId}`;

// A new key for the application of a project, shown once. The one before stops working.
export async function renewWidgetKey(
  db: Database,
  sealer: Sealer,
  projectId: string,
): Promise<Result<{ projectKey: string; key: string }, "UNKNOWN_PROJECT">> {
  const [project] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
  if (project === undefined) {
    return fail("UNKNOWN_PROJECT");
  }
  const key = randomBytes(32).toString("hex");
  const values = { sealedKey: sealer.seal(key, keyContext(projectId)), updatedAt: new Date() };
  await db
    .insert(widgetKeys)
    .values({ projectId, ...values })
    .onConflictDoUpdate({ target: widgetKeys.projectId, set: values });
  return succeed({ projectKey: project.key, key });
}

export interface OpenedWidget {
  origins: string[];
  // The key of each project, by the code of the project.
  keys: Map<string, string>;
  // The projects whose key was sealed with another secret than the one of this installation.
  unreadable: string[];
}

// For the server, the only one that can read the keys.
export async function openWidget(db: Database, sealer: Sealer | undefined): Promise<OpenedWidget> {
  const [sites, sealed] = await Promise.all([
    db.selectDistinct({ origin: widgetSites.origin }).from(widgetSites),
    db
      .select({
        projectId: projects.id,
        projectKey: projects.key,
        sealedKey: widgetKeys.sealedKey,
      })
      .from(widgetKeys)
      .innerJoin(projects, eq(projects.id, widgetKeys.projectId)),
  ]);
  const opened = sealed.map(({ projectId, projectKey, sealedKey }) => ({
    projectKey,
    key: sealer?.open(sealedKey, keyContext(projectId)),
  }));
  return {
    origins: sites.map(({ origin }) => origin).toSorted(),
    keys: new Map(
      opened.flatMap(({ projectKey, key }) => (key === undefined ? [] : [[projectKey, key]])),
    ),
    unreadable: opened.flatMap(({ projectKey, key }) => (key === undefined ? [projectKey] : [])),
  };
}
