import { beforeEach, describe, expect, it } from "vitest";

import { useAppTestDatabase, useServerTestDatabase, useTestDatabase } from "../../test/database.ts";
import {
  addChannelLink,
  listChannelLinks,
  listProjectRows,
  setProjectArchived,
} from "../admin/catalog.ts";
import { projectChannels, widgetKeys } from "../db/schema.ts";
import { seedDatabase } from "../db/seed.ts";
import { createSealer } from "./seal.ts";
import {
  addWidgetSite,
  listWidgetSites,
  openWidget,
  removeWidgetSite,
  renewWidgetKey,
  widgetSiteInput,
} from "./widget.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const sealer = createSealer("s".repeat(32));
const origin = "https://portail.exemple.fr";

beforeEach(async () => {
  await seedDatabase(getDatabase());
  await getDatabase().delete(projectChannels);
});

async function projectId(key = "PORTAL"): Promise<string> {
  const found = (await listProjectRows(getAppDatabase())).find((row) => row.key === key);
  if (found === undefined) {
    throw new Error(`No project ${key}`);
  }
  return found.id;
}

const parse = (value: string) =>
  widgetSiteInput.safeParse({ projectId: crypto.randomUUID(), origin: value }).data?.origin;

describe("the sites of the widget", () => {
  it("are added once, and lead to their project", async () => {
    const site = { projectId: await projectId(), origin };

    expect((await addWidgetSite(getAppDatabase(), site)).ok).toBe(true);
    expect(await addWidgetSite(getAppDatabase(), site)).toEqual({
      ok: false,
      error: "ALREADY_LINKED",
    });

    expect(await listWidgetSites(getAppDatabase())).toMatchObject([
      { origin, projectKey: "PORTAL", hasKey: false },
    ]);
    expect(await listChannelLinks(getAppDatabase())).toMatchObject([
      { channel: "WIDGET", projectKey: "PORTAL", externalId: "PORTAL" },
    ]);
    expect((await openWidget(getServerDatabase(), sealer)).origins).toEqual([origin]);
  });

  it("keep the link that a project already had", async () => {
    const id = await projectId();
    await addChannelLink(getAppDatabase(), {
      projectId: id,
      channel: "WIDGET",
      externalId: "PORTAL",
    });

    expect((await addWidgetSite(getAppDatabase(), { projectId: id, origin })).ok).toBe(true);
    expect(await listChannelLinks(getAppDatabase())).toHaveLength(1);
  });

  it("are refused for a project that ended", async () => {
    const id = await projectId();
    await setProjectArchived(getAppDatabase(), id, true);

    const refused = { ok: false, error: "UNKNOWN_PROJECT" };
    expect(await addWidgetSite(getAppDatabase(), { projectId: id, origin })).toEqual(refused);
    expect(await renewWidgetKey(getAppDatabase(), sealer, id)).toEqual(refused);
  });

  it("are taken away", async () => {
    const added = await addWidgetSite(getAppDatabase(), { projectId: await projectId(), origin });
    const id = added.ok ? added.value : "";

    expect(await removeWidgetSite(getAppDatabase(), id)).toEqual({
      ok: true,
      value: { origin, isKeyCancelled: false },
    });
    expect(await removeWidgetSite(getAppDatabase(), id)).toEqual({ ok: false, error: "NOT_FOUND" });
    expect((await openWidget(getServerDatabase(), sealer)).origins).toEqual([]);
  });

  it("are read from the address of a page, over HTTPS but on this machine", async () => {
    expect(parse("https://Portail.exemple.fr/accueil?x=1")).toBe(origin);
    expect(parse("http://localhost:4114/")).toBe("http://localhost:4114");
    expect(parse("https://bücher.exemple.fr:8443")).toBe("https://xn--bcher-kva.exemple.fr:8443");
    expect(parse("https://intranet")).toBe("https://intranet");
    expect(parse("https://10.1.2.3/")).toBe("https://10.1.2.3");
    for (const wrong of [
      "http://portail.exemple.fr",
      "portail.exemple.fr",
      "javascript:alert(1)",
      "https://un.exemple.fr,https://deux.exemple.fr",
      "https://portail,exemple.fr",
      "https://*.exemple.fr",
    ]) {
      expect(parse(wrong)).toBeUndefined();
    }
  });
});

describe("the key of the application of a project", () => {
  it("is given once, and opened by the server only", async () => {
    const id = await projectId();
    await addWidgetSite(getAppDatabase(), { projectId: id, origin });
    const first = await renewWidgetKey(getAppDatabase(), sealer, id);
    const second = await renewWidgetKey(getAppDatabase(), sealer, id);
    const key = second.ok ? second.value.key : "";

    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(first).not.toEqual(second);
    expect((await listWidgetSites(getAppDatabase()))[0]?.hasKey).toBe(true);
    expect((await openWidget(getServerDatabase(), sealer)).keys).toEqual(
      new Map([["PORTAL", key]]),
    );
    expect(JSON.stringify(await getDatabase().select().from(widgetKeys))).not.toContain(key);
  });

  it("is told apart when it was sealed with another secret", async () => {
    const id = await projectId();
    await addWidgetSite(getAppDatabase(), { projectId: id, origin });
    await renewWidgetKey(getAppDatabase(), createSealer("t".repeat(32)), id);

    expect(await openWidget(getServerDatabase(), sealer)).toEqual({
      origins: [origin],
      keys: new Map(),
      unreadable: ["PORTAL"],
      replaced: ["PORTAL"],
    });
  });

  it("is cancelled with the last site of the project, and works again only once renewed", async () => {
    const id = await projectId();
    const sites = [origin, "https://autre.exemple.fr"].map(async (address) => {
      const added = await addWidgetSite(getAppDatabase(), { projectId: id, origin: address });
      return added.ok ? added.value : "";
    });
    const [first = "", last = ""] = await Promise.all(sites);
    await renewWidgetKey(getAppDatabase(), sealer, id);

    expect(await removeWidgetSite(getAppDatabase(), first)).toMatchObject({
      value: { isKeyCancelled: false },
    });
    expect((await openWidget(getServerDatabase(), sealer)).keys.size).toBe(1);

    expect(await removeWidgetSite(getAppDatabase(), last)).toMatchObject({
      value: { isKeyCancelled: true },
    });
    const cancelled = { keys: new Map(), unreadable: [], replaced: ["PORTAL"] };
    expect(await openWidget(getServerDatabase(), sealer)).toMatchObject(cancelled);

    await addWidgetSite(getAppDatabase(), { projectId: id, origin });
    expect((await listWidgetSites(getAppDatabase()))[0]?.hasKey).toBe(false);
    await renewWidgetKey(getAppDatabase(), sealer, id);
    expect((await openWidget(getServerDatabase(), sealer)).keys.size).toBe(1);
  });

  it.each([
    ["a project", false],
    ["a project that ended", true],
  ])("never outlives the last two sites of %s, taken away at once", async (_name, isArchived) => {
    const id = await projectId();
    const ids: string[] = [];
    for (const address of [origin, "https://autre.exemple.fr"]) {
      // oxlint-disable-next-line no-await-in-loop
      const added = await addWidgetSite(getAppDatabase(), { projectId: id, origin: address });
      ids.push(added.ok ? added.value : "");
    }
    await renewWidgetKey(getAppDatabase(), sealer, id);
    // A project that ended can come back, with its key.
    await setProjectArchived(getAppDatabase(), id, isArchived);

    const removed = await Promise.all(ids.map((site) => removeWidgetSite(getAppDatabase(), site)));

    expect(removed.filter((site) => site.ok && site.value.isKeyCancelled)).toHaveLength(1);
    await setProjectArchived(getAppDatabase(), id, false);
    const refused = { ok: false, error: "NOT_FOUND" };
    expect(await renewWidgetKey(getAppDatabase(), sealer, id)).toEqual(refused);
    expect((await openWidget(getServerDatabase(), sealer)).keys.size).toBe(0);
  });

  it("has no use once its project ended, readable or not", async () => {
    const id = await projectId();
    await addWidgetSite(getAppDatabase(), { projectId: id, origin });
    await renewWidgetKey(getAppDatabase(), sealer, id);
    await setProjectArchived(getAppDatabase(), id, true);

    const unused = { keys: new Map(), unreadable: [], replaced: ["PORTAL"] };
    expect(await openWidget(getServerDatabase(), sealer)).toMatchObject(unused);
    expect(await openWidget(getServerDatabase(), undefined)).toMatchObject(unused);
  });
});
