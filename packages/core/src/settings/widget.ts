import { randomBytes } from "node:crypto";

import { and, asc, eq, notExists } from "drizzle-orm";
import { z } from "zod";

import type { Database, Transaction } from "../db/client.ts";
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
      hasKey: widgetKeys.hasKey,
    })
    .from(widgetSites)
    .innerJoin(projects, eq(projects.id, widgetSites.projectId))
    .leftJoin(widgetKeys, eq(widgetKeys.projectId, widgetSites.projectId))
    .orderBy(asc(projects.key), asc(widgetSites.origin));
  return rows.map((row) => Object.assign(row, { hasKey: row.hasKey === true }));
}

// One change at a time to the sites and the key of a project: its key never outlives its last site.
async function lockProject(tx: Transaction, projectId: string) {
  const [project] = await tx
    .select({ key: projects.key, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  return project;
}

// Lets a site show the widget, and makes its messages lead to the project.
export async function addWidgetSite(
  db: Database,
  { projectId, origin }: WidgetSiteInput,
): Promise<Result<string, "ALREADY_LINKED" | "UNKNOWN_PROJECT">> {
  return db.transaction(async (tx) => {
    const project = await lockProject(tx, projectId);
    if (project === undefined || project.archivedAt !== null) {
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

// The last site of a project takes its key away: whoever kept it can no longer write as its people.
export async function removeWidgetSite(
  db: Database,
  id: string,
): Promise<Result<{ origin: string; isKeyCancelled: boolean }, "NOT_FOUND">> {
  return db.transaction(async (tx) => {
    const [site] = await tx
      .select({ projectId: widgetSites.projectId })
      .from(widgetSites)
      .where(eq(widgetSites.id, id));
    if (site === undefined) {
      return fail("NOT_FOUND");
    }
    await lockProject(tx, site.projectId);
    const [removed] = await tx
      .delete(widgetSites)
      .where(eq(widgetSites.id, id))
      .returning({ origin: widgetSites.origin, projectId: widgetSites.projectId });
    if (removed === undefined) {
      return fail("NOT_FOUND");
    }
    const { origin, projectId } = removed;
    const cancelled = await tx
      .update(widgetKeys)
      .set({ sealedKey: null, updatedAt: new Date() })
      .where(
        and(
          eq(widgetKeys.projectId, projectId),
          widgetKeys.hasKey,
          notExists(
            tx
              .select({ id: widgetSites.id })
              .from(widgetSites)
              .where(eq(widgetSites.projectId, projectId)),
          ),
        ),
      )
      .returning({ projectId: widgetKeys.projectId });
    return succeed({ origin, isKeyCancelled: cancelled.length > 0 });
  });
}

const keyContext = (projectId: string) => `WIDGET ${projectId}`;

// A new key for the application of a project, shown once. The one before stops working.
export async function renewWidgetKey(
  db: Database,
  sealer: Sealer,
  projectId: string,
): Promise<Result<{ projectKey: string; key: string }, "UNKNOWN_PROJECT" | "NOT_FOUND">> {
  return db.transaction(async (tx) => {
    const project = await lockProject(tx, projectId);
    if (project === undefined || project.archivedAt !== null) {
      return fail("UNKNOWN_PROJECT");
    }
    const [site] = await tx
      .select({ id: widgetSites.id })
      .from(widgetSites)
      .where(eq(widgetSites.projectId, projectId))
      .limit(1);
    // Taken away meanwhile, with its key.
    if (site === undefined) {
      return fail("NOT_FOUND");
    }
    const key = randomBytes(32).toString("hex");
    const values = { sealedKey: sealer.seal(key, keyContext(projectId)), updatedAt: new Date() };
    await tx
      .insert(widgetKeys)
      .values({ projectId, ...values })
      .onConflictDoUpdate({ target: widgetKeys.projectId, set: values });
    return succeed({ projectKey: project.key, key });
  });
}

export interface OpenedWidget {
  origins: string[];
  // The key of each project, by the code of the project.
  keys: Map<string, string>;
  // The projects whose key was sealed with another secret than the one of this installation.
  unreadable: string[];
  // Every project that was given a key here, even cancelled or unreadable: its key of the installation no
  // longer counts.
  replaced: string[];
}

// For the server, the only one that can read the keys.
export async function openWidget(db: Database, sealer: Sealer | undefined): Promise<OpenedWidget> {
  const [sites, sealed] = await Promise.all([
    db.selectDistinct({ origin: widgetSites.origin }).from(widgetSites),
    db
      .select({
        projectId: projects.id,
        projectKey: projects.key,
        archivedAt: projects.archivedAt,
        sealedKey: widgetKeys.sealedKey,
      })
      .from(widgetKeys)
      .innerJoin(projects, eq(projects.id, widgetKeys.projectId)),
  ]);
  // The people of a project that ended are no longer recognized: its key has no use.
  const opened = sealed.flatMap(({ projectId, projectKey, archivedAt, sealedKey }) =>
    sealedKey === null || archivedAt !== null
      ? []
      : [{ projectKey, key: sealer?.open(sealedKey, keyContext(projectId)) }],
  );
  return {
    origins: sites.map(({ origin }) => origin).toSorted(),
    keys: new Map(
      opened.flatMap(({ projectKey, key }) => (key === undefined ? [] : [[projectKey, key]])),
    ),
    unreadable: opened.flatMap(({ projectKey, key }) => (key === undefined ? [projectKey] : [])),
    replaced: sealed.map(({ projectKey }) => projectKey),
  };
}
