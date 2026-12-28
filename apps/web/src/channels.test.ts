import {
  createSealer,
  listProjectRows,
  openAccountMailbox,
  openChannelAccounts,
  openWidget,
  saveChannelStates,
  saveStaffAccount,
} from "@request-agent/core";
import {
  seedDatabase,
  useAppTestDatabase,
  useServerTestDatabase,
  useTestDatabase,
} from "@request-agent/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccountChecks } from "./account-checks.ts";
import { createWebApp, type WebAppOptions } from "./app.ts";
import type { Email, Mailer, MailerSettings } from "./mailer.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();
const getServerDatabase = useServerTestDatabase();

const password = "a long staff password";
const origin = "https://kira.example";
const sealer = createSealer("s".repeat(32));
const right = { confirm: password };
const slackKeys = { botToken: "xoxb-secret-1", appToken: "xapp-secret-2" };
const gmail = {
  provider: "GMAIL",
  address: "demandes@exemple.fr",
  password: "abcd efgh ijkl mnop",
};
const other = {
  provider: "OTHER",
  address: "demandes@exemple.fr",
  imapHost: "imap.exemple.fr",
  smtpHost: "smtp.exemple.fr",
  password: "boite-secrete",
};

const checkSlack = vi.fn<AccountChecks["slack"]>();
const checkMailbox = vi.fn<AccountChecks["mailbox"]>();
const checkSender = vi.fn<AccountChecks["sender"]>();
const createMailer = vi.fn<(settings: MailerSettings) => Mailer>();
let sent: { from: string; email: Email }[];
let audited: string[];
let app: ReturnType<typeof createWebApp>;
let cookie: string;

function start(options: Partial<WebAppOptions> = {}) {
  app = createWebApp({
    db: getAppDatabase(),
    timeZone: "Europe/Paris",
    publicOrigin: origin,
    linkOrigin: origin,
    widgetOrigin: "https://widget.example",
    sealer,
    accountChecks: { slack: checkSlack, mailbox: checkMailbox, sender: checkSender },
    createMailer,
    onAudit: (event) => audited.push(event),
    ...options,
  });
}

const post = async (path: string, fields: Record<string, string>) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie },
    body: new URLSearchParams(fields),
  });
const page = async (path: string) => (await app.request(path, { headers: { cookie } })).text();

async function signIn(email: string): Promise<string> {
  const answer = await post("/login", { email, password });
  return answer.headers.get("set-cookie")?.split(";")[0] ?? "";
}

// When the mailbox was saved, as the page keeps it next to the field of the password.
const shownAt = async () => ({
  savedAt: /name="savedAt" value="([^"]+)"/.exec(await page("/admin/channels/email"))?.[1] ?? "",
});

const accounts = () => openChannelAccounts(getServerDatabase(), sealer);

const savedSending = () => openAccountMailbox(getAppDatabase(), sealer);
const invite = (email: string) =>
  post("/admin/invitations", { email, name: "Fred", role: "MEMBER", ...right });
const projectId = async () =>
  (await listProjectRows(getAppDatabase())).find(({ key }) => key === "PORTAL")?.id ?? "";
const savedWidget = () => openWidget(getServerDatabase(), sealer);

// What the server tells about a channel, which is connected unless said otherwise.
const tell = (report: Partial<Parameters<typeof saveChannelStates>[1][number]>, at = new Date()) =>
  saveChannelStates(
    getServerDatabase(),
    [
      {
        channel: "SLACK",
        state: "ON",
        source: "SITE",
        label: null,
        problem: null,
        settingsAt: null,
        since: at,
        ...report,
      },
    ],
    at,
  );

beforeEach(async () => {
  await seedDatabase(getDatabase());
  for (const [email, role] of [
    ["eve.admin@team.example", "ADMIN"],
    ["dana.support@team.example", "MEMBER"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop
    await saveStaffAccount(getAppDatabase(), { email, name: "Eve", password, role });
  }
  audited = [];
  sent = [];
  for (const check of [checkSlack, checkMailbox, checkSender, createMailer]) {
    check.mockReset();
  }
  checkSlack.mockResolvedValue({ ok: true, value: undefined });
  checkMailbox.mockResolvedValue({ ok: true, value: { unread: 0 } });
  checkSender.mockResolvedValue({ ok: true, value: undefined });
  createMailer.mockImplementation(({ from }) => ({
    send: async (email) => void sent.push({ from, email }),
    check: () => Promise.resolve(),
  }));
  cookie = "";
  start();
  cookie = await signIn("eve.admin@team.example");
});

describe("the page of the channels", () => {
  it("tells the state of each one", async () => {
    await tell({ label: "Exemple" });
    await tell({ channel: "EMAIL", state: "OFF", source: null });
    await tell({ channel: "WIDGET", state: "PROBLEM", problem: "UNREACHABLE" });

    const text = await page("/admin/channels");

    expect(text).toContain("Espace « Exemple »");
    expect(text).toContain("KIRA ne reçoit aucun e-mail");
    expect(text).toContain("Le widget ne démarre pas");
    // Nothing changes by itself: the page does not load again under the hand of the person.
    expect(text).not.toContain("data-refresh");
  });

  it("follows a change until the server took it up", async () => {
    await tell({});
    await post("/admin/channels/slack", { ...slackKeys, ...right });

    const during = await page("/admin/channels");
    expect(during).toContain("Changement en cours");
    expect(during).toContain('data-refresh="5"');

    await tell({ settingsAt: (await accounts()).SLACK?.updatedAt ?? null });
    expect(await page("/admin/channels")).not.toContain("Changement en cours");
  });

  it("warns the administrators on the other pages, and nobody else", async () => {
    await tell({});
    expect(await page("/requests")).not.toContain("voir comment le réparer");
    await tell({ state: "PROBLEM", problem: "KEY_REFUSED" });

    expect(await page("/requests")).toContain('href="/admin/channels/slack">voir comment');
    // The page of the channels tells it itself.
    expect(await page("/admin/channels")).not.toContain("voir comment le réparer");

    await tell({}, new Date(Date.now() - 10 * 60_000));
    expect(await page("/requests")).toContain("Le serveur de KIRA ne répond pas");

    cookie = await signIn("dana.support@team.example");
    expect(await page("/requests")).not.toContain("Le serveur de KIRA ne répond pas");
  });

  it("tells when the server stopped", async () => {
    await tell({}, new Date(Date.now() - 10 * 60_000));

    expect(await page("/admin/channels")).toContain("Le serveur de KIRA ne répond pas");
    expect(await page("/admin/channels/slack")).toContain("Aucun canal ne reçoit de message");
  });

  it.each([
    ["slack", 2],
    ["email", 1],
    ["sending", 1],
  ])(
    "keeps the browser from filling in the password of KIRA as a key of %s",
    async (path, keys) => {
      const text = await page(`/admin/channels/${path}`);

      const kinds = [...text.matchAll(/type="password"[^>]*autocomplete="([a-z-]+)"/g)].map(
        ([, kind]) => kind,
      );
      expect(kinds.filter((kind) => kind === "new-password")).toHaveLength(keys);
      expect(kinds).not.toContain("off");
    },
  );

  it.each(["slack", "email", "email/password", "sending", "widget/sites", "widget/key"])(
    "lets no member change %s",
    async (path) => {
      cookie = await signIn("dana.support@team.example");

      expect((await post(`/admin/channels/${path}`, { ...slackKeys, ...right })).status).toBe(403);
    },
  );
});

describe("Slack", () => {
  it("opens the site of Slack with the app of KIRA filled in", async () => {
    expect(await page("/admin/channels/slack")).toContain(
      'href="https://api.slack.com/apps?new_app=1&amp;manifest_yaml=',
    );
  });

  it("is plugged in with keys that Slack accepts, never shown nor logged", async () => {
    await tell({ state: "OFF" });

    const answer = await post("/admin/channels/slack", { ...slackKeys, ...right });

    expect(answer.headers.get("location")).toBe("/admin/channels?done=slack");
    expect(checkSlack).toHaveBeenCalledExactlyOnceWith(slackKeys);
    expect((await accounts()).SLACK).toMatchObject({ account: { keys: slackKeys } });
    const pages = [await page("/admin/channels"), await page("/admin/channels/slack")];
    expect(pages.join("") + audited.join("")).not.toContain("secret");
    expect(audited).toContainEqual(expect.stringContaining("saved the keys of Slack"));
  });

  it("keeps the keys in use when Slack refuses the new ones", async () => {
    await post("/admin/channels/slack", { ...slackKeys, ...right });
    checkSlack.mockResolvedValue({ ok: false, error: "SECOND_KEY_REFUSED" });

    const answer = await post("/admin/channels/slack", {
      botToken: "xoxb-new",
      appToken: "xapp-new",
      ...right,
    });

    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("Slack refuse la deuxième clé");
    expect((await accounts()).SLACK).toMatchObject({ account: { keys: slackKeys } });
  });

  it("asks for the password of the administrator before anything", async () => {
    const answers = [
      await post("/admin/channels/slack", { ...slackKeys, confirm: "wrong" }),
      await post("/admin/channels/slack/unplug", { confirm: "wrong" }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([400, 400]);
    expect(checkSlack).not.toHaveBeenCalled();
    expect(await accounts()).toEqual({});
  });

  it("does not take one key for the other", async () => {
    const answer = await post("/admin/channels/slack", {
      botToken: slackKeys.appToken,
      appToken: slackKeys.botToken,
      ...right,
    });

    expect(answer.status).toBe(400);
    expect(await answer.text()).toContain("la première commence par xoxb-");
  });

  it("is unplugged, and its keys erased", async () => {
    await post("/admin/channels/slack", { ...slackKeys, ...right });

    await post("/admin/channels/slack/unplug", right);

    expect((await accounts()).SLACK?.kind).toBe("UNPLUGGED");

    // Plugged in again, KIRA leaves to the team what was written meanwhile.
    await post("/admin/channels/slack", { ...slackKeys, ...right });
    expect((await accounts()).SLACK).toMatchObject({ answersSince: expect.any(Date) });
  });

  it("is not unplugged when it could not be plugged in again", async () => {
    await post("/admin/channels/slack", { ...slackKeys, ...right });
    start({ sealer: undefined });

    expect(await page("/admin/channels/slack")).not.toContain("/admin/channels/slack/unplug");
    expect((await post("/admin/channels/slack/unplug", right)).status).toBe(409);
    expect((await accounts()).SLACK?.kind).toBe("ACCOUNT");
  });

  it("tells what is missing when the installation cannot keep keys", async () => {
    start({ sealer: undefined });

    expect(await page("/admin/channels/slack")).toContain("SETTINGS_SECRET");
    expect(await page("/admin/channels/slack")).not.toContain('name="botToken"');
    expect((await post("/admin/channels/slack", { ...slackKeys, ...right })).status).toBe(409);
    expect(await accounts()).toEqual({});
  });
});

// What the page tells when the mailbox of Gmail cannot be used.
const told = async (error: "MAILBOX_UNREACHABLE" | "SENDING_UNREACHABLE") => {
  checkMailbox.mockResolvedValue({ ok: false, error });
  return (await post("/admin/channels/email", { ...gmail, ...right })).text();
};

describe("the mailbox of the clients", () => {
  it("is plugged in with the servers of Gmail and the password as Google shows it", async () => {
    const answer = await post("/admin/channels/email", { ...gmail, ...right });

    expect(answer.headers.get("location")).toBe("/admin/channels?done=email");
    expect((await accounts()).EMAIL).toMatchObject({
      account: {
        options: { address: gmail.address, imapHost: "imap.gmail.com" },
        keys: { password: "abcdefghijklmnop" },
      },
    });
  });

  it("is not plugged in while unread emails wait, unless the person agrees to answer them", async () => {
    checkMailbox.mockResolvedValue({ ok: true, value: { unread: 12 } });

    const refused = await post("/admin/channels/email", { ...gmail, ...right });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("12 e-mails non lus");
    expect(await accounts()).toEqual({});

    await post("/admin/channels/email", { ...gmail, ...right, answerUnread: "true" });
    expect((await accounts()).EMAIL?.kind).toBe("ACCOUNT");
  });

  it("tells whether Gmail cannot be read or cannot send, with the port to open", async () => {
    expect(await told("MAILBOX_UNREACHABLE")).toMatch(/pas à lire la boîte : .* port 993\./);
    expect(await told("SENDING_UNREACHABLE")).toMatch(/pas à envoyer d&#39;e-mail : .* port 587\./);
  });

  it("shows again what was typed after a refusal, but for the password", async () => {
    checkMailbox.mockResolvedValue({ ok: false, error: "MAILBOX_UNREACHABLE" });

    const answer = await post("/admin/channels/email", { ...other, ...right });
    const text = await answer.text();

    expect(answer.status).toBe(409);
    expect(text).toContain("Le serveur qui reçoit ne répond pas");
    expect(text).toContain('value="imap.exemple.fr"');
    expect(text + audited.join("")).not.toContain("boite-secrete");
    expect(await accounts()).toEqual({});
  });

  it("takes a new password for the same servers, whatever waits in it", async () => {
    await post("/admin/channels/email", { ...other, ...right });
    await tell({ channel: "EMAIL", state: "PROBLEM", problem: "KEY_REFUSED" });
    checkMailbox.mockResolvedValue({ ok: true, value: { unread: 3 } });

    await post("/admin/channels/email/password", {
      password: "nouveau",
      imapHost: "imap.evil.example",
      ...(await shownAt()),
      ...right,
    });

    expect((await accounts()).EMAIL).toMatchObject({
      account: { options: { imapHost: "imap.exemple.fr" }, keys: { password: "nouveau" } },
    });
  });

  it("asks for the password of the administrator before anything", async () => {
    await post("/admin/channels/email", { ...other, ...right });

    const answers = [
      await post("/admin/channels/email", { ...gmail, confirm: "wrong" }),
      await post("/admin/channels/email/password", { password: "nouveau", confirm: "wrong" }),
      await post("/admin/channels/email/unplug", { confirm: "wrong" }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([400, 400, 400]);
    expect(checkMailbox).toHaveBeenCalledOnce();
    expect((await accounts()).EMAIL).toMatchObject({
      account: { options: { address: other.address }, keys: { password: other.password } },
    });
  });

  it("does not put a password on a mailbox that someone else just changed", async () => {
    await post("/admin/channels/email", { ...other, ...right });
    checkMailbox.mockImplementationOnce(async () => {
      await post("/admin/channels/email", { ...gmail, ...right });
      return { ok: true, value: { unread: 0 } };
    });

    const answer = await post("/admin/channels/email/password", {
      password: "nouveau",
      ...(await shownAt()),
      ...right,
    });

    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("une autre personne a changé cette boîte");
    expect((await accounts()).EMAIL).toMatchObject({
      account: { options: { address: gmail.address }, keys: { password: "abcdefghijklmnop" } },
    });
  });

  it("never sends a password to the server of a mailbox that the page did not show", async () => {
    await post("/admin/channels/email", { ...other, ...right });
    const shown = await shownAt();
    await post("/admin/channels/email", { ...gmail, ...right });
    checkMailbox.mockClear();

    const answer = await post("/admin/channels/email/password", {
      password: "nouveau",
      ...shown,
      ...right,
    });

    expect(answer.status).toBe(409);
    expect(checkMailbox).not.toHaveBeenCalled();
  });

  it("goes on in the mailbox of the installation given again, and starts afresh in another", async () => {
    await tell({ channel: "EMAIL", source: "INSTALLATION", label: other.address });

    await post("/admin/channels/email", { ...other, ...right });
    expect((await accounts()).EMAIL).toMatchObject({ answersSince: null });

    await post("/admin/channels/email", { ...gmail, ...right });
    expect((await accounts()).EMAIL).toMatchObject({ answersSince: expect.any(Date) });
  });

  it("tells what to do when its password is refused", async () => {
    await post("/admin/channels/email", { ...gmail, ...right });
    await tell({
      channel: "EMAIL",
      state: "PROBLEM",
      problem: "KEY_REFUSED",
      settingsAt: (await accounts()).EMAIL?.updatedAt ?? null,
    });

    const text = await page("/admin/channels/email");

    expect(text).toContain("La boîte refuse le mot de passe depuis le");
    expect(text).toContain("quand le mot de passe du compte change");
    // Another address is given only when asked: the page opens on what to do.
    expect(text).toMatch(/<details\s*>/);
    expect(await page("/admin/channels/email?provider=OTHER")).toContain("<details open>");
  });

  it("is unplugged, and its password erased", async () => {
    await post("/admin/channels/email", { ...gmail, ...right });

    await post("/admin/channels/email/unplug", right);

    expect((await accounts()).EMAIL?.kind).toBe("UNPLUGGED");
  });
});

describe("the mailbox that writes to the team", () => {
  const sending = { ...gmail, address: "comptes@exemple.fr" };

  it("sends the next invitation once changed, then gives way to the one of the installation", async () => {
    start({
      accountMail: {
        origin,
        address: "installation@exemple.fr",
        send: async (email) => void sent.push({ from: "installation@exemple.fr", email }),
      },
    });
    expect(await page("/admin/channels")).toContain("installation@exemple.fr");

    await post("/admin/channels/sending", { ...sending, ...right });
    expect(await page("/admin/channels")).toContain("comptes@exemple.fr");
    await invite("fred@team.example");

    await post("/admin/channels/sending/forget", right);
    expect(await savedSending()).toBeUndefined();
    await invite("gina@team.example");

    expect(sent.map(({ from, email }) => [from, email.to])).toEqual([
      ["comptes@exemple.fr", "fred@team.example"],
      ["installation@exemple.fr", "gina@team.example"],
    ]);
    expect(sent[0]?.email.text).toContain(`${origin}/link/`);
  });

  it("is not changed for one that does not sign KIRA in", async () => {
    checkSender.mockResolvedValue({ ok: false, error: "SENDING_REFUSED" });

    const answer = await post("/admin/channels/sending", { ...sending, ...right });

    expect(answer.status).toBe(409);
    expect(await answer.text()).toContain("Google refuse cette adresse ou ce mot de passe");
    expect(await savedSending()).toBeUndefined();
  });

  it("asks for the password of the administrator before anything", async () => {
    await post("/admin/channels/sending", { ...sending, ...right });

    const answers = [
      await post("/admin/channels/sending", { ...sending, confirm: "wrong" }),
      await post("/admin/channels/sending/forget", { confirm: "wrong" }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([400, 400]);
    expect(checkSender).toHaveBeenCalledOnce();
    expect((await savedSending())?.kind).toBe("ACCOUNT");
  });

  it("is not taken without the address to write in the links", async () => {
    start({ linkOrigin: undefined });

    expect(await page("/admin/channels/sending")).toContain("WEB_PUBLIC_ORIGIN");
    expect((await post("/admin/channels/sending", { ...sending, ...right })).status).toBe(400);
    expect(await savedSending()).toBeUndefined();
  });

  it("tells that its password can no longer be read", async () => {
    await post("/admin/channels/sending", { ...sending, ...right });
    start({ sealer: createSealer("t".repeat(32)) });

    expect(await page("/admin/channels")).toContain("ne peut plus lire le mot de passe");
  });
});

describe("the widget", () => {
  const site = "https://portail.exemple.fr";
  const add = async (address = `${site}/commandes?page=2`) =>
    post("/admin/channels/widget/sites", {
      projectId: await projectId(),
      origin: address,
      ...right,
    });

  it("is allowed on a site, whose code is shown", async () => {
    await tell({ channel: "WIDGET", state: "OFF", source: null });

    const answer = await add();
    const text = await page(answer.headers.get("location") ?? "");

    expect((await savedWidget()).origins).toEqual([site]);
    expect(text).toContain(
      "&lt;script src=&quot;https://widget.example/widget/widget.js&quot; data-project=&quot;PORTAL&quot; defer&gt;",
    );
    // The page tells where the recognized people are.
    expect(text).toContain('dans <a href="/admin/contacts">Contacts</a> à leur première');
    // The server starts the widget with its first site.
    expect(text).toContain("Changement en cours");
  });

  it.each([
    ["http://portail.exemple.fr", 400, "commence par https://"],
    [site, 409, "déjà ajouté"],
  ])("refuses the address %s", async (address, status, message) => {
    await add();

    const answer = await add(address);

    expect(answer.status).toBe(status);
    const text = await answer.text();
    expect(text).toContain(message);
    expect(text).toContain(`value="${address}"`);
  });

  it("gives a key for the developer once, and never again", async () => {
    const path = (await add()).headers.get("location") ?? "";
    const siteId = new URL(path, origin).searchParams.get("site") ?? "";

    const text = await (
      await post("/admin/channels/widget/key", { site: siteId, ...right })
    ).text();

    const key = (await savedWidget()).keys.get("PORTAL") ?? "missing";
    expect(text).toContain(key);
    expect(text).toContain("createHmac(&quot;sha256&quot;");
    expect((await page(path)) + audited.join("")).not.toContain(key);
    expect(await page(path)).toContain("a déjà une clé");
  });

  it("asks for the password of the administrator before a site or a key", async () => {
    const path = (await add()).headers.get("location") ?? "";
    const siteId = new URL(path, origin).searchParams.get("site") ?? "";

    const answers = [
      await post("/admin/channels/widget/key", { site: siteId, confirm: "wrong" }),
      await post("/admin/channels/widget/sites", {
        projectId: await projectId(),
        origin: "https://autre.exemple.fr",
        confirm: "wrong",
      }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([400, 400]);
    expect(await savedWidget()).toMatchObject({ origins: [site], keys: new Map() });
  });

  it("is taken away from a site", async () => {
    const path = (await add()).headers.get("location") ?? "";
    const siteId = new URL(path, origin).searchParams.get("site") ?? "";

    const answer = await post(`/admin/channels/widget/sites/${siteId}/remove`, {});

    expect(answer.headers.get("location")).toContain("done=siteRemoved");
    expect((await savedWidget()).origins).toEqual([]);
    expect((await post(`/admin/channels/widget/sites/${siteId}/remove`, {})).status).toBe(404);
  });

  it("cancels the key of a project with its last site", async () => {
    const path = (await add()).headers.get("location") ?? "";
    const siteId = new URL(path, origin).searchParams.get("site") ?? "";
    await post("/admin/channels/widget/key", { site: siteId, ...right });
    expect((await savedWidget()).keys.size).toBe(1);

    const answer = await post(`/admin/channels/widget/sites/${siteId}/remove`, {});

    expect(await page(answer.headers.get("location") ?? "")).toContain("sa clé est annulée");
    expect((await savedWidget()).keys.size).toBe(0);
  });

  it("tells what is missing to write the code", async () => {
    const path = (await add()).headers.get("location") ?? "";
    start({ widgetOrigin: undefined });

    expect(await page(path)).toContain("WIDGET_PUBLIC_ORIGIN");
  });
});
