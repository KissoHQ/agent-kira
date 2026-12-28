import {
  connectDatabase,
  listStaff,
  maxDailyPasswordLinks,
  maxRecentLinks,
  saveStaffAccount,
} from "@request-agent/core";
import { useAppTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { createWebApp, type WebAppOptions } from "./app.ts";
import { type Email, UnconfirmedEmailError } from "./mailer.ts";
import { maxRunningChecks, maxWaitingChecks } from "./password-checks.ts";
import { accountLimits, linkRequestLimits } from "./sign-in-limiter.ts";

const getDatabase = useTestDatabase();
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

const unreachable = () => new Error("connect ECONNREFUSED");
const lostConnection = () => new UnconfirmedEmailError(new Error("Connection closed"));
// Every email given to the mail server, sent or not.
let attempted: Email[];

function start(options: Partial<WebAppOptions> = {}) {
  app = createWebApp({
    db: getAppDatabase(),
    timeZone: "Europe/Paris",
    publicOrigin: origin,
    adminEmail: eve,
    accountMail: {
      origin,
      send: async (email) => {
        attempted.push(email);
        if (mailServerIsDown) {
          throw unreachable();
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
  attempted = [];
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

  it.each([
    ["a name", { name: " " }, "Indiquez votre nom"],
    [
      "a password short enough",
      { password: "x".repeat(129), repeat: "x".repeat(129) },
      "trop long",
    ],
  ])("is not created without %s, and the link stays", async (_, wrong, told) => {
    await post("/first-admin", { email: eve });
    const refused = await post(linkSent(), { ...chosen, name: "Eve", ...wrong });

    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(told);
    expect(await listStaff(getAppDatabase())).toHaveLength(0);
    expect((await post(linkSent(), { ...chosen, name: "Eve" })).status).toBe(303);
  });

  it("signs in at once after trying before the account existed", async () => {
    await repeat(accountLimits.maxAttempts, () => signIn(eve, newPassword));
    expect(await (await signIn(eve, newPassword)).text()).toContain('href="/first-admin"');
    await post("/first-admin", { email: eve });
    await post(linkSent(), { ...chosen, name: "Eve" });

    expect((await signIn(eve, newPassword)).status).toBe(303);
  });

  it("is told where to ask for another link when theirs ended", async () => {
    expect(await (await app.request("/link/ended")).text()).toContain('href="/first-admin"');
    await account(eve, "ADMIN");
    const page = await (await app.request("/link/ended")).text();
    expect(page).not.toContain('href="/first-admin"');
    expect(page).toContain('href="/forgot-password"');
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

  it("answers before looking for the account, so its time tells nothing", async () => {
    // The links are locked: looking for the account waits, and so does the email.
    const lock = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const held = getDatabase().transaction(async (tx) => {
      await tx.execute("select pg_advisory_xact_lock(hashtext('staff_links'))");
      locked.resolve();
      await lock.promise;
    });
    await locked.promise;

    const answer = await app.request("/forgot-password", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ email: dana }),
    });

    expect(answer.status).toBe(200);
    expect(attempted).toHaveLength(0);
    lock.resolve();
    await held;
    await Promise.all(background);
    expect(sent).toMatchObject([{ to: dana }]);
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
    const answers = await repeat(linkRequestLimits.maxAttempts, ask);
    expect(answers.every(({ status }) => status === 200)).toBe(true);

    expect((await ask()).status).toBe(429);
    await Promise.all(background);
    expect(sent).toHaveLength(maxRecentLinks);
    // Asking for links never stops someone from signing in.
    expect((await signIn(dana, password)).status).toBe(303);
  });

  it("cannot use up the links of the day from one network address", () => {
    const { maxAttempts, lockDurationMs } = linkRequestLimits;
    const day = 24 * 60 * 60 * 1000;

    expect((day / lockDurationMs) * maxAttempts).toBeLessThan(maxDailyPasswordLinks);
  });

  it("keeps the link of an email the mail server may have taken", async () => {
    start({
      accountMail: {
        origin,
        send: (email) => {
          sent.push(email);
          return Promise.reject(lostConnection());
        },
      },
    });

    await post("/forgot-password", { email: dana });

    expect((await post(linkSent(), chosen)).status).toBe(303);
  });

  it("is told that no email leaves, whatever the email and before any is tried", async () => {
    start({
      accountMail: {
        origin,
        send: async (email) => void attempted.push(email),
        check: () => Promise.reject(new Error("Invalid login")),
      },
    });

    const known = await post("/forgot-password", { email: dana });
    const unknown = await post("/forgot-password", { email: "nobody@team.example" });

    expect([known.status, unknown.status]).toEqual([503, 503]);
    const page = await known.text();
    // Nothing could be sent: these requests do not count among those of the network address.
    const others = await repeat(linkRequestLimits.maxAttempts, () =>
      post("/forgot-password", { email: dana }),
    );
    expect(new Set(others.map(({ status }) => status))).toEqual(new Set([503]));
    expect(page).toContain("arrive pas à envoyer");
    expect(await unknown.text()).toBe(page);
    expect(attempted).toHaveLength(0);
  });

  it("is told to try later when too many passwords are being checked", async () => {
    await post("/forgot-password", { email: dana });
    const answers = await repeat(maxRunningChecks + maxWaitingChecks + 1, () =>
      post(linkSent(), chosen),
    );

    const statuses = answers.map(({ status }) => status);
    expect(statuses).toContain(503);
    expect(statuses.filter((status) => status === 303)).toHaveLength(1);
  });

  it("logs an email that could not leave, never the link, and lets the person ask again", async () => {
    mailServerIsDown = true;
    await repeat(maxRecentLinks, () => post("/forgot-password", { email: dana }));
    expect(failures).toHaveLength(maxRecentLinks);
    const lost = /link\/(\S+)/.exec(attempted[0]?.text ?? "")?.[1] ?? "no link";
    mailServerIsDown = false;

    await post("/forgot-password", { email: dana });

    const token = linkSent().split("/").at(-1) ?? "";
    await post(linkSent(), chosen);
    expect(audited.join("\n")).toContain(dana);
    for (const secret of [token, lost]) {
      expect(`${audited.join("\n")}${failures.map(String).join("\n")}`).not.toContain(secret);
    }
  });

  it("is told to try later when the database does not answer, whatever the email", async () => {
    // Nothing listens on this port.
    const down = connectDatabase("postgresql://nobody:none@127.0.0.1:1/none");
    start({ db: down.db });

    const answers = [
      await post("/forgot-password", { email: dana }),
      await post("/forgot-password", { email: "nobody@team.example" }),
      await app.request("/first-admin"),
      await post("/first-admin", { email: eve }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([503, 503, 503, 503]);
    expect(await answers.at(-1)?.text()).toContain("KIRA ne répond pas");
    // The page to sign in still shows.
    expect((await app.request("/login")).status).toBe(200);
    // The reason is in the logs.
    expect(failures.map(({ message }) => message).join()).toContain("select 1");
    await down.close();
    expect(attempted).toHaveLength(0);
  });

  it("still sees the page to sign in when the database is stuck", async () => {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = getDatabase().transaction(async (tx) => {
      await tx.execute("lock table staff_accounts in access exclusive mode");
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    const answer = await app.request("/login");
    release.resolve();
    await held;

    expect(answer.status).toBe(200);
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

  it("stays when the mail server may have taken it, and the administrator is told", async () => {
    start({
      accountMail: {
        origin,
        send: (email) => {
          sent.push(email);
          return Promise.reject(sent.length === 1 ? lostConnection() : unreachable());
        },
      },
    });

    const answer = await invite();

    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("pas confirmé");
    expect(await team()).toContain("Invitations en attente");
    expect(audited.join("\n")).toContain("UNCONFIRMED");
    expect((await app.request(linkSent())).status).toBe(200);
  });

  it("keeps working when the next one cannot leave", async () => {
    await invite();
    const first = linkSent();
    mailServerIsDown = true;
    await invite();

    expect((await app.request(first)).status).toBe(200);
  });

  it("is replaced by the next one", async () => {
    await invite();
    const first = linkSent();
    await invite();

    expect((await app.request(first)).status).toBe(404);
    expect((await app.request(linkSent())).status).toBe(200);
  });

  it("is told as sent even when the earlier ones could not be ended", async () => {
    const unlucky = new Proxy(getAppDatabase(), {
      get: (db, name, receiver) =>
        name === "update"
          ? () => {
              throw new Error("Database down");
            }
          : Reflect.get(db, name, receiver),
    });
    start({
      db: unlucky,
      accountMail: { origin, send: (email) => Promise.resolve(void sent.push(email)) },
    });

    expect((await invite()).headers.get("location")).toBe("/admin/staff?done=invited");

    expect((await app.request(linkSent())).status).toBe(200);
    expect(failures.map(({ message }) => message)).toEqual(["Database down"]);
    expect(audited.join("\n")).toContain(`invited "${fred.email}"`);
  });

  it("can be withdrawn even once no email can be sent, and an account created without one", async () => {
    await invite();
    const action = /action="(\/admin\/invitations\/[^"]+)"/.exec(await team())?.[1] ?? "";
    start({ accountMail: undefined });

    expect((await post(action, {}, { cookie })).status).toBe(303);
    expect((await app.request(linkSent())).status).toBe(404);
    await post("/admin/staff", { ...fred, password: newPassword, confirm: password }, { cookie });
    expect((await signIn(fred.email, newPassword)).status).toBe(303);
  });

  it("tells the administrators alone that no email leaves, until one does", async () => {
    await account(dana);
    const member = (await signIn(dana, password)).headers.get("set-cookie")?.split(";")[0] ?? "";
    const notice = "n'arrive plus à envoyer d'e-mails";
    expect(await team()).not.toContain(notice);
    mailServerIsDown = true;
    await invite();

    expect(await team()).toContain(notice);
    const seen = await app.request("/", { headers: { cookie: member } });
    expect(await seen.text()).not.toContain(notice);

    mailServerIsDown = false;
    await invite();
    expect(await team()).not.toContain(notice);
  });

  it("does not take one refused address for a failure of the mailbox", async () => {
    const refused = Object.assign(new Error("No such user"), {
      command: "RCPT TO",
      responseCode: 550,
      response: "550 5.1.1 No such user",
    });
    start({ accountMail: { origin, send: () => Promise.reject(refused) } });

    expect((await invite()).status).toBe(503);
    expect(await team()).not.toContain("n'arrive plus à envoyer");
  });

  it("is not even created when the mailbox does not work", async () => {
    start({
      accountMail: {
        origin,
        send: async (email) => void attempted.push(email),
        check: () => Promise.reject(new Error("Invalid login")),
      },
    });

    const answer = await invite();

    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("pas pu partir");
    expect(await team()).not.toContain("Invitations en attente");
    expect(attempted).toHaveLength(0);
  });

  it("shows a wrong mailbox as soon as the interface starts", async () => {
    start({
      accountMail: {
        origin,
        send: () => Promise.resolve(),
        check: () => Promise.reject(new Error("Invalid login")),
      },
    });
    await Promise.all(background);

    expect(await team()).toContain("n'arrive plus à envoyer d'e-mails");
    expect(failures).toHaveLength(1);
  });

  it("tells the old address of a member that an administrator replaced it", async () => {
    await account(dana);
    const member = (await listStaff(getAppDatabase())).find((row) => row.email === dana);
    const path = `/admin/staff/${member?.contactId}`;

    await post(path, { email: dana, name: "Dana S.", confirm: password }, { cookie });
    expect(sent).toHaveLength(0);
    await post(path, { email: "dana@new.example", name: "Dana", confirm: password }, { cookie });
    expect(sent).toMatchObject([{ to: dana, subject: /e-mail de votre compte/ }]);
  });
});
