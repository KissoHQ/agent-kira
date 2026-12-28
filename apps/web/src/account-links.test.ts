import { listStaff, maxRecentLinks, saveStaffAccount } from "@request-agent/core";
import { useAppTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { createWebApp, type WebAppOptions } from "./app.ts";
import type { Email } from "./mailer.ts";
import { accountLimits, addressLimits } from "./sign-in-limiter.ts";

useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const eve = "eve.admin@team.example";
const dana = "dana.support@team.example";
const password = "a long staff password";
const newPassword = "another long password";
const origin = "https://kira.example";

let app: ReturnType<typeof createWebApp>;
let sent: Email[];
let audited: string[];
let failures: Error[];
let background: Promise<void>[];
let mailServerIsDown: boolean;

function start(options: Partial<WebAppOptions> = {}) {
  app = createWebApp({
    db: getAppDatabase(),
    timeZone: "Europe/Paris",
    publicOrigin: origin,
    adminEmail: eve,
    accountMail: {
      origin,
      send: async (email) => {
        if (mailServerIsDown) {
          throw new Error("Connection refused");
        }
        sent.push(email);
      },
    },
    onBackground: (work) => background.push(work),
    onAudit: (event) => audited.push(event),
    onError: (error) => failures.push(error),
    ...options,
  });
}

beforeEach(() => {
  sent = [];
  audited = [];
  failures = [];
  background = [];
  mailServerIsDown = false;
  start();
});

// Sends a form, then waits for the emails that leave after the answer.
async function post(path: string, fields: Record<string, string>, headers = {}) {
  const response = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin, ...headers },
    body: new URLSearchParams(fields),
  });
  await Promise.all(background);
  return response;
}

// The same request sent several times at once.
const repeat = <T>(times: number, send: () => Promise<T>) =>
  Promise.all(Array.from({ length: times }, send));

const account = (email: string, role: "ADMIN" | "MEMBER" = "MEMBER") =>
  saveStaffAccount(getAppDatabase(), { email, name: "Dana", password, role });

const signIn = (email: string, given: string) => post("/login", { email, password: given });

// The path of the link in the last email.
function linkSent(): string {
  const link = /https:\/\/kira\.example(\/link\/\S+)/.exec(sent.at(-1)?.text ?? "")?.[1];
  if (link === undefined) {
    throw new Error("No link was sent");
  }
  return link;
}

const chosen = { password: newPassword, repeat: newPassword };

describe("the first administrator", () => {
  it("creates their account from the sign-in page, with a link sent to them", async () => {
    expect(await (await app.request("/login")).text()).toContain('href="/first-admin"');

    await post("/first-admin", { email: "Eve.Admin@Team.example" });
    expect(sent).toMatchObject([{ to: eve }]);
    const link = linkSent();
    const page = await app.request(link);
    expect(await page.text()).toContain(eve);
    // The address of the page holds the token: no other site may learn it.
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("cache-control")).toBe("no-store");

    const created = await post(link, { ...chosen, name: "Eve Admin" });

    expect(created.headers.get("location")).toBe("/login?done=created");
    expect(created.headers.get("set-cookie")).toBeNull();
    expect((await signIn(eve, newPassword)).headers.get("location")).toBe("/");
    expect(await listStaff(getAppDatabase())).toMatchObject([
      { email: eve, name: "Eve Admin", role: "ADMIN" },
    ]);
    expect(await (await app.request("/login")).text()).not.toContain('href="/first-admin"');
    expect((await post(link, { ...chosen, name: "Eve" })).status).toBe(404);
  });

  it("sends nothing to anyone else, and answers the same", async () => {
    const expected = await post("/first-admin", { email: eve });
    const stranger = await post("/first-admin", { email: "stranger@evil.example" });

    expect(await stranger.text()).toBe(await expected.text());
    expect(stranger.status).toBe(expected.status);
    expect(sent).toHaveLength(1);
  });

  it("is not created again once there is one", async () => {
    await account(dana, "ADMIN");

    expect(await (await app.request("/first-admin")).text()).toContain("déjà un administrateur");
    await post("/first-admin", { email: eve });
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["the email of the administrator", { adminEmail: undefined }],
    ["the mailbox", { accountMail: undefined }],
  ])("tells which settings are missing without %s", async (_, missing) => {
    start(missing);

    expect(await (await app.request("/first-admin")).text()).toContain("WEB_ADMIN_EMAIL");
    await post("/first-admin", { email: eve });
    expect(sent).toHaveLength(0);
  });
});

describe("a forgotten password", () => {
  beforeEach(async () => {
    await account(eve, "ADMIN");
    await account(dana);
  });

  it("is replaced with a link sent by email, then the person is told and signs in", async () => {
    expect(await (await app.request("/login")).text()).toContain('href="/forgot-password"');
    const session = (await signIn(dana, password)).headers.get("set-cookie")?.split(";")[0] ?? "";
    await post("/forgot-password", { email: dana });
    const link = linkSent();

    const changed = await post(link, chosen);

    expect(changed.headers.get("location")).toBe("/login?done=password");
    const page = await app.request("/login?done=password");
    expect(await page.text()).toContain("Mot de passe changé");
    expect(sent.at(-1)).toMatchObject({ to: dana, subject: /a été changé/ });
    expect((await app.request("/", { headers: { cookie: session } })).status).toBe(303);
    expect((await signIn(dana, password)).status).toBe(401);
    expect((await signIn(dana, newPassword)).status).toBe(303);
    expect((await app.request(link)).status).toBe(404);
  });

  it("answers the same for an unknown email, and sends nothing to it", async () => {
    const known = await post("/forgot-password", { email: dana });
    const unknown = await post("/forgot-password", { email: "nobody@team.example" });

    expect(await unknown.text()).toBe(await known.text());
    expect(unknown.status).toBe(known.status);
    expect(sent).toHaveLength(1);
  });

  it("answers before the email leaves, so its time tells nothing", async () => {
    const email = Promise.withResolvers<void>();
    start({ accountMail: { origin, send: () => email.promise } });

    const answer = await app.request("/forgot-password", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ email: dana }),
    });

    expect(answer.status).toBe(200);
    email.resolve();
    await Promise.all(background);
  });

  it("lets in a person kept out by too many attempts", async () => {
    await repeat(accountLimits.maxAttempts, () => signIn(dana, "a wrong password!"));
    expect((await signIn(dana, password)).status).toBe(429);
    await post("/forgot-password", { email: dana });

    await post(linkSent(), chosen);

    expect((await signIn(dana, newPassword)).status).toBe(303);
  });

  it("refuses two different passwords or a short one, and keeps the link", async () => {
    await post("/forgot-password", { email: dana });
    const link = linkSent();

    const different = await post(link, { ...chosen, repeat: password });
    expect(different.status).toBe(400);
    expect(await different.text()).toContain("sont différents");
    expect((await post(link, { password: "short", repeat: "short" })).status).toBe(400);
    expect((await post(link, chosen)).status).toBe(303);
  });

  it("refuses a form sent from another site", async () => {
    await post("/forgot-password", { email: dana });

    const forged = await post(linkSent(), chosen, { origin: "https://evil.example" });

    expect(forged.status).toBe(403);
    expect((await signIn(dana, password)).status).toBe(303);
  });

  it("limits the emails to one person, and the requests of one address", async () => {
    const ask = () => post("/forgot-password", { email: dana });
    const answers = await repeat(addressLimits.maxAttempts, ask);
    expect(answers.every(({ status }) => status === 200)).toBe(true);

    expect((await ask()).status).toBe(429);
    await Promise.all(background);
    expect(sent).toHaveLength(maxRecentLinks);
    // Asking for links never stops someone from signing in.
    expect((await signIn(dana, password)).status).toBe(303);
  });

  it("logs an email that could not leave, never the link, and lets the person ask again", async () => {
    mailServerIsDown = true;
    await repeat(maxRecentLinks, () => post("/forgot-password", { email: dana }));
    expect(failures).toHaveLength(maxRecentLinks);
    mailServerIsDown = false;

    await post("/forgot-password", { email: dana });

    const token = linkSent().split("/").at(-1) ?? "";
    await post(linkSent(), chosen);
    expect(audited.join("\n")).toContain(dana);
    expect(audited.join("\n")).not.toContain(token);
  });

  it("sends to the administrator when no email can leave", async () => {
    start({ accountMail: undefined });

    expect(await (await app.request("/forgot-password")).text()).toContain("administrateur");
    expect((await post("/forgot-password", { email: dana })).status).toBe(200);
    expect(sent).toHaveLength(0);
  });
});

describe("an invitation", () => {
  const fred = { email: "fred@team.example", name: "Fred <b>", role: "MEMBER" };
  let cookie: string;

  beforeEach(async () => {
    await account(eve, "ADMIN");
    cookie = (await signIn(eve, password)).headers.get("set-cookie")?.split(";")[0] ?? "";
  });

  const invite = (fields: Record<string, string> = {}) =>
    post("/admin/invitations", { ...fred, confirm: password, ...fields }, { cookie });
  const team = async () => (await app.request("/admin/staff", { headers: { cookie } })).text();

  it("lets a person create their account with their own password", async () => {
    expect((await invite()).headers.get("location")).toBe("/admin/staff?done=invited");
    expect(sent).toMatchObject([{ to: fred.email }]);
    // What an administrator types never goes in an email.
    expect(sent[0]?.text).not.toContain("Fred");
    expect(await team()).toContain("Fred &lt;b&gt;");

    expect((await post(linkSent(), chosen)).headers.get("location")).toBe("/login?done=created");

    expect((await signIn(fred.email, newPassword)).status).toBe(303);
    expect(await team()).not.toContain("Invitations en attente");
  });

  it("is withdrawn by the administrator", async () => {
    await invite();
    const action = /action="(\/admin\/invitations\/[^"]+)"/.exec(await team())?.[1] ?? "";

    expect((await post(action, {}, { cookie })).status).toBe(303);

    expect((await app.request(linkSent())).status).toBe(404);
    expect((await post(action, {}, { cookie })).status).toBe(404);
  });

  it("needs the password of the administrator", async () => {
    expect((await invite({ confirm: "wrong" })).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("is refused to a member", async () => {
    await account(dana);
    cookie = (await signIn(dana, password)).headers.get("set-cookie")?.split(";")[0] ?? "";

    expect((await invite()).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it("is cancelled when the email cannot leave, and the administrator is told", async () => {
    mailServerIsDown = true;

    const answer = await invite();

    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("pas pu partir");
    expect(await team()).not.toContain("Invitations en attente");
    expect(failures).toHaveLength(1);
  });
});
