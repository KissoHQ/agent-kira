import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addMessageToRequest,
  attachments,
  createRequest,
  fileMessageBeyondLimit,
  fileUnhandledMessage,
  forwardToTeam,
  getRequestRecord,
  linkSimilarRequest,
  messages,
  prepareTurn,
  recordMessages,
  requests,
  saveStaffAccount,
  unclassifiedTurn,
} from "@request-agent/core";
import {
  alice,
  bruno,
  classified,
  seedDatabase,
  storeMessage,
  testEmbedder,
  useAppTestDatabase,
  useTestDatabase,
} from "@request-agent/core/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { createWebApp } from "./app.ts";
import { maxRunningChecks, maxWaitingChecks } from "./password-checks.ts";
import { accountLimits, addressLimits, knownBrowsersLimits } from "./sign-in-limiter.ts";

const getDatabase = useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const email = "dana.support@team.example";
const password = "a long staff password";
const origin = "http://localhost";

let app: ReturnType<typeof createWebApp>;

beforeEach(async () => {
  await seedDatabase(getDatabase());
  await saveStaffAccount(getAppDatabase(), { email, name: "Dana Support", password });
  app = createWebApp({ db: getAppDatabase(), timeZone: "Europe/Paris" });
});

// Where a request comes from, as the Node.js server gives it to the app.
const fromAddress = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });

// A sign-in form sent from this address.
const signInWith = (body: Record<string, string>, address: string) =>
  app.request(
    "/login",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams(body),
    },
    fromAddress(address),
  );

async function post(
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin, ...headers },
    body: new URLSearchParams(fields),
  });
}

async function signIn(): Promise<string> {
  const response = await post("/login", { email, password });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (cookie === undefined) {
    throw new Error("No session cookie");
  }
  return cookie;
}

// The browser of Dana signed in once, then signed out.
async function browserOfDana(): Promise<string> {
  const response = await post("/login", { email, password });
  const cookies = response.headers.getSetCookie();
  const session = cookies.find((cookie) => cookie.startsWith("__Host-session="));
  const device = cookies.find((cookie) => cookie.startsWith("__Host-device="));
  await post("/logout", {}, { cookie: session?.split(";")[0] ?? "" });
  expect(device).toMatch(
    /^__Host-device=[0-9a-f]{64}; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
  );
  return device?.split(";")[0] ?? "";
}
const signInWithCookie = async (cookie: string, given = password, account = email) =>
  (await post("/login", { email: account, password: given }, { cookie })).status;
async function failAsStranger(times: number): Promise<void> {
  for (let failure = 0; failure < times; failure += 1) {
    // oxlint-disable-next-line no-await-in-loop
    await post("/login", { email, password: "wrong password" });
  }
}

async function fileForBruno(text: string) {
  const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: text });
  const turn = await prepareTurn(getAppDatabase(), {
    messageId,
    trust: "VERIFIED",
    channelAddress: null,
  });
  const ofBruno = classified(turn, { title: "Erreur 500 sur le portail" }, text);
  const result = await createRequest(getAppDatabase(), ofBruno, {});
  if (!result.ok) {
    throw new Error(result.error);
  }
  return { turn: ofBruno, reference: result.value.request.reference };
}
const portalRequest = async (text: string) => (await fileForBruno(text)).reference;

// Alice works on two projects, so a message she did not tie to one waits for a review.
async function requestToReview(): Promise<string> {
  const messageId = await storeMessage(getDatabase(), {
    sender: alice,
    bodyText: "Le bouton ne marche plus.",
  });
  const turn = await prepareTurn(getAppDatabase(), {
    messageId,
    trust: "VERIFIED",
    channelAddress: null,
  });
  const filed = await fileUnhandledMessage(
    getAppDatabase(),
    await unclassifiedTurn(getAppDatabase(), turn),
  );
  if (filed === undefined) {
    throw new Error("The request was not filed");
  }
  return filed.reference;
}

async function record(reference: string) {
  const found = await getRequestRecord(getAppDatabase(), reference);
  if (found === undefined) {
    throw new Error(`${reference} not found`);
  }
  return found;
}

describe("sign-in", () => {
  it("sends a visitor without a session to the sign-in page, and back to the page after", async () => {
    const home = await app.request("/");
    const asked = await app.request("/review?page=2");
    const form = await post("/requests/REQ-0001/review", { status: "CLOSED" });

    expect(home.status).toBe(303);
    expect(home.headers.get("location")).toBe("/login");
    expect(asked.headers.get("location")).toBe("/login?next=%2Freview%3Fpage%3D2");
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toBe("/login");
    const signedIn = await post("/login", { email, password, next: "/review?page=2" });
    expect(signedIn.headers.get("location")).toBe("/review?page=2");
  });

  it("never sends a person to another site after signing in", async () => {
    const responses = [];
    for (const next of [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      // Browsers drop tabs and line breaks from an address: these lead to evil.example.
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "/ /evil.example",
    ]) {
      // One after the other: each sign-in succeeds, so the attempts of the account start again.
      // oxlint-disable-next-line no-await-in-loop
      responses.push(await post("/login", { email, password, next }));
    }

    expect(responses.map((response) => response.headers.get("location"))).toEqual(
      Array.from({ length: 7 }, () => "/"),
    );
  });

  it("ends the session the browser held when the person signs in again", async () => {
    const first = await signIn();

    await post("/login", { email, password }, { cookie: first });

    expect((await app.request("/", { headers: { cookie: first } })).status).toBe(303);
  });

  it("opens a session in a protected cookie with the right password", async () => {
    const response = await post("/login", { email, password });

    expect(response.status).toBe(303);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-session=[\w-]{43};/);
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("Domain");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    const home = await app.request("/", { headers: { cookie: cookie.split(";")[0] ?? "" } });
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Dana Support");
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    const wrongPassword = await post("/login", { email, password: "wrong password" });
    const unknownEmail = await post("/login", { email: "nobody@team.example", password });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.headers.get("set-cookie")).toBe(null);
    expect(await wrongPassword.text()).toContain("E-mail ou mot de passe incorrect.");
    expect(await unknownEmail.text()).toContain("E-mail ou mot de passe incorrect.");
  });

  it("refuses even the right password after too many failures", async () => {
    for (let failure = 0; failure < accountLimits.maxAttempts; failure += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await post("/login", { email, password: "wrong password" });
    }

    const response = await post("/login", { email, password });

    expect(response.status).toBe(429);
    expect(response.headers.get("set-cookie")).toBe(null);
    expect(response.headers.get("retry-after")).toBe("900");
    expect(await response.text()).toContain("Réessayez dans 15 minutes.");
  });

  describe("while a stranger fails on purpose", () => {
    it("lets in the browser that already signed in, and keeps the stranger out", async () => {
      const cookie = await browserOfDana();
      await failAsStranger(accountLimits.maxAttempts);

      expect(await signInWithCookie(cookie)).toBe(303);
      expect(await signInWithCookie("")).toBe(429);
    });

    it("lets it in even when the stranger shares its network address", async () => {
      const cookie = await browserOfDana();
      for (let index = 0; index < addressLimits.maxAttempts; index += 1) {
        // oxlint-disable-next-line no-await-in-loop
        await post("/login", { email: `user-${index}@team.example`, password: "guess" });
      }

      expect(await signInWithCookie(cookie)).toBe(303);
      expect(await signInWithCookie("")).toBe(429);
    });

    it("gives nothing to the browser of someone else, nor to an invented one", async () => {
      const cookie = await browserOfDana();
      const eli = "eli@team.example";
      await saveStaffAccount(getAppDatabase(), { email: eli, name: "Eli", password });
      for (let failure = 0; failure < accountLimits.maxAttempts; failure += 1) {
        // oxlint-disable-next-line no-await-in-loop
        await post("/login", { email: eli, password: "wrong password" });
      }

      expect(await signInWithCookie(cookie, password, eli)).toBe(429);
      expect(await signInWithCookie(`__Host-device=${"0".repeat(64)}`, password, eli)).toBe(429);
    });

    it("gives the known browser a few attempts too", async () => {
      const cookie = await browserOfDana();
      for (let failure = 0; failure < accountLimits.maxAttempts; failure += 1) {
        // oxlint-disable-next-line no-await-in-loop
        expect(await signInWithCookie(cookie, "wrong password")).toBe(401);
      }

      expect(await signInWithCookie(cookie)).toBe(429);
    });
  });

  it("stops a member who signs in again and again, which would keep the team out", async () => {
    let cookie = "";
    for (let count = 0; count < knownBrowsersLimits.maxAttempts + 1; count += 1) {
      // oxlint-disable-next-line no-await-in-loop
      const response = await post("/login", { email, password }, { cookie });
      const device = response.headers.getSetCookie().find((set) => set.startsWith("__Host-device"));
      cookie = device?.split(";")[0] ?? cookie;
    }

    expect(await signInWithCookie(cookie)).toBe(429);
  });

  it("does not count an attempt whose password could not be checked", async () => {
    // More at once than the queue of checks takes, each from an account and an address of its own.
    const emails = Array.from(
      { length: maxRunningChecks + maxWaitingChecks + 10 },
      (_, index) => `user-${index}@team.example`,
    );
    const answers = await Promise.all(
      emails.map(async (user, index) =>
        signInWith({ email: user, password: "guess" }, `203.0.113.${index}`),
      ),
    );
    const refused = emails[answers.findIndex(({ status }) => status === 503)];
    const again = [];
    for (let attempt = 0; attempt < accountLimits.maxAttempts; attempt += 1) {
      again.push(
        // oxlint-disable-next-line no-await-in-loop
        (await signInWith({ email: refused ?? "", password: "guess" }, "198.51.100.4")).status,
      );
    }

    expect(again).toEqual([401, 401, 401, 401, 401]);
  });

  it("checks only the allowed number of passwords when many attempts arrive at once", async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => post("/login", { email, password: "wrong password" })),
    );

    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(accountLimits.maxAttempts);
    expect(statuses.filter((status) => status === 429)).toHaveLength(
      20 - accountLimits.maxAttempts,
    );
  });

  it("limits one network address trying a few passwords on many accounts", async () => {
    const tries = Array.from({ length: addressLimits.maxAttempts }, (_, index) => index);
    for (const index of tries) {
      // oxlint-disable-next-line no-await-in-loop
      await app.request(
        "/login",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin },
          body: new URLSearchParams({ email: `user-${index}@team.example`, password: "guess" }),
        },
        fromAddress("203.0.113.7"),
      );
    }

    const sameAddress = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams({ email, password }),
      },
      fromAddress("203.0.113.7"),
    );
    const otherAddress = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams({ email, password }),
      },
      fromAddress("198.51.100.4"),
    );

    expect(sameAddress.status).toBe(429);
    expect(otherAddress.status).toBe(303);
  });

  it("keeps counting an address that alternates failures and successes", async () => {
    const address = "203.0.113.9";
    for (let attempt = 0; attempt < addressLimits.maxAttempts; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await signInWith(
        attempt % 2 === 0
          ? { email: `user-${attempt}@team.example`, password: "guess" }
          : { email, password },
        address,
      );
    }

    expect((await signInWith({ email, password }, address)).status).toBe(429);
  });

  it("counts one IPv6 network as one address", async () => {
    // Another account each time, so only the limit of the address can refuse.
    let account = 0;
    const signInFrom = (address: string) => {
      account += 1;
      return app.request(
        "/login",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin },
          body: new URLSearchParams({ email: `user-${account}@team.example`, password: "guess" }),
        },
        fromAddress(address),
      );
    };
    for (let attempt = 0; attempt < addressLimits.maxAttempts; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await signInFrom(`2001:db8:1:2::${(attempt + 1).toString(16)}`);
    }

    expect((await signInFrom("2001:db8:1:2:ffff::1")).status).toBe(429);
    expect((await signInFrom("2001:db8:1:3::1")).status).toBe(401);
  });

  it("counts the address added by a trusted proxy, not the one of the proxy", async () => {
    const proxied = createWebApp({
      db: getAppDatabase(),
      timeZone: "Europe/Paris",
      trustProxy: true,
    });
    const viaProxy = (forwardedFor: string, guess: string) =>
      proxied.request(
        "/login",
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin,
            // A client may send its own header first: the proxy adds the real address last.
            "x-forwarded-for": `10.0.0.1, ${forwardedFor}`,
          },
          body: new URLSearchParams({ email: "someone@team.example", password: guess }),
        },
        fromAddress("127.0.0.1"),
      );
    for (let index = 0; index < addressLimits.maxAttempts; index += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await proxied.request(
        "/login",
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin,
            "x-forwarded-for": "203.0.113.7",
          },
          body: new URLSearchParams({ email: `user-${index}@team.example`, password: "guess" }),
        },
        fromAddress("127.0.0.1"),
      );
    }

    expect((await viaProxy("203.0.113.7", "guess")).status).toBe(429);
    expect((await viaProxy("198.51.100.4", "guess")).status).toBe(401);
  });

  it("refuses a form too large to be a form of the interface, before reading it", async () => {
    const response = await post("/login", { email, password: "x".repeat(100_000) });

    expect(response.status).toBe(413);
    expect(await response.text()).toContain("Formulaire trop long");
    expect(response.headers.get("set-cookie")).toBe(null);
  });

  it("refuses an email longer than any account can have", async () => {
    const response = await post("/login", { email: `${"a".repeat(250)}@team.example`, password });

    expect(response.status).toBe(401);
    expect(await response.text()).toContain("E-mail ou mot de passe incorrect.");
  });

  it("accepts the forms of its public origin behind a reverse proxy, and logs each sign-in", async () => {
    const events: string[] = [];
    const proxied = createWebApp({
      db: getAppDatabase(),
      timeZone: "Europe/Paris",
      publicOrigin: "https://kira.example.com",
      onAudit: (event) => events.push(event),
    });
    // The proxy reaches the interface over plain HTTP on this machine.
    const signInFrom = (from: string, secret: string) =>
      proxied.request("http://127.0.0.1:4112/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: from },
        body: new URLSearchParams({ email, password: secret }),
      });

    expect((await signInFrom("https://kira.example.com", "wrong password")).status).toBe(401);
    expect((await signInFrom("https://kira.example.com", password)).status).toBe(303);
    expect((await signInFrom("https://evil.example", password)).status).toBe(403);
    expect(events).toEqual([
      `Sign-in refused for "${email}" from unknown: wrong email or password`,
      `Signed in: "${email}" from unknown`,
    ]);
  });

  it("refuses a form sent from another site", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");

    const response = await post(
      `/requests/${reference}/review`,
      { status: "CLOSED" },
      { origin: "https://evil.example", cookie },
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("<h1>Formulaire refusé</h1>");
    expect((await record(reference)).status).toBe("NEW");
  });

  it("ends the session when the person signs out", async () => {
    const cookie = await signIn();

    const response = await post("/logout", {}, { cookie });

    expect(response.status).toBe(303);
    expect(response.headers.get("set-cookie")).toMatch(/^__Host-session=;/);
    expect((await app.request("/", { headers: { cookie } })).status).toBe(303);
  });
});

describe("pages", () => {
  it("lists and filters requests", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const waiting = await requestToReview();

    const all = await (await app.request("/", { headers: { cookie } })).text();
    const filtered = await (
      await app.request("/?needsReview=true&status=", { headers: { cookie } })
    ).text();

    expect(all).toContain(reference);
    expect(all).toContain(waiting);
    expect(all).toContain("2 demandes");
    expect(filtered).toContain(waiting);
    expect(filtered).not.toContain(`>${reference}<`);
  });

  it("finds a request from the start of a word, inside the part that the script replaces", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");

    const found = await (await app.request("/?query=porta", { headers: { cookie } })).text();
    const none = await (await app.request("/?query=facture", { headers: { cookie } })).text();

    expect(found).toMatch(new RegExp(`<div id="results">[\\s\\S]*>${reference}<`));
    expect(found).toContain('<p class="muted" role="status">1 demande</p>');
    expect(none).toContain('<p class="muted" role="status">0 demande</p>');
  });

  it("shows the type, status, priority and source as colored badges", async () => {
    const cookie = await signIn();
    await portalRequest("Le portail plante.");

    const list = await (await app.request("/", { headers: { cookie } })).text();

    expect(list).toContain(`<span class="badge badge-gray">Bug</span>`);
    expect(list).toContain(`<span class="badge badge-green">Nouvelle</span>`);
    expect(list).toContain(`<span class="badge badge-red">Haute</span>`);
    expect(list).toContain(`<span class="badge badge-gray">E-mail</span>`);
  });

  it("marks the open page in the navigation", async () => {
    const cookie = await signIn();

    const list = await (await app.request("/", { headers: { cookie } })).text();
    const queue = await (await app.request("/review", { headers: { cookie } })).text();

    expect(list).toContain(`<a href="/" aria-current="page">Demandes</a>`);
    expect(list).not.toContain(`<a href="/review" aria-current="page">`);
    expect(queue).not.toContain(`<a href="/" aria-current="page">`);
    expect(queue).toContain(`<a href="/review" aria-current="page">À revoir</a>`);
  });

  it("refuses unknown filter values", async () => {
    const cookie = await signIn();

    const response = await app.request("/?status=DONE", { headers: { cookie } });

    expect(response.status).toBe(400);
  });

  it("shows the review queue with the reasons", async () => {
    const cookie = await signIn();
    const waiting = await requestToReview();

    const queue = await (await app.request("/review", { headers: { cookie } })).text();

    expect(queue).toContain(waiting);
    expect(queue).toContain("Message non traité par l&#39;agent");
  });

  it("shows a question the agent passed to the team, in the queue and in the history", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const messageId = await storeMessage(getDatabase(), {
      sender: bruno,
      bodyText: "C'est pour quand ?",
    });
    const followUp = classified(
      await prepareTurn(getAppDatabase(), { messageId, trust: "VERIFIED", channelAddress: null }),
    );
    await addMessageToRequest(getAppDatabase(), followUp, { reference });
    await forwardToTeam(getAppDatabase(), followUp, { question: "Quand est-ce prévu ?" });

    const queue = await (await app.request("/review", { headers: { cookie } })).text();
    const page = await (
      await app.request(`/requests/${reference}`, { headers: { cookie } })
    ).text();

    expect(queue).toContain("Question transmise à l&#39;équipe");
    expect(page).toContain("Revue demandée");
    expect(page).toContain(
      "raison : Question transmise à l&#39;équipe, question : Quand est-ce prévu ?",
    );
  });

  it("shows a request with its messages, escaping what senders wrote", async () => {
    const cookie = await signIn();
    const reference = await portalRequest(`<script>alert("x")</script> Le portail plante.`);

    const response = await app.request(`/requests/${reference}`, { headers: { cookie } });
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; Le portail plante.");
    expect(body).not.toContain("<script>");
    expect(body).toContain("Bruno Leroy");
    expect(body).toContain("Classée");
    expect(body).toContain("confiance : 90 %");
    expect(body).toContain(`<div class="detail-main">`);
    expect(body).toContain(`<aside class="detail-side">`);
  });

  it("tells the team when an email was too large to be read whole", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const page = async () =>
      (await app.request(`/requests/${reference}`, { headers: { cookie } })).text();

    expect(await page()).not.toContain("E-mail trop volumineux");
    await getDatabase().update(messages).set({ isCut: true });
    expect(await page()).toContain("E-mail trop volumineux : seul son début a été lu.");
  });

  it("shows the messages of a request a page at a time, with links to the others", async () => {
    const reference = await portalRequest("Premier message");
    const [first] = await getDatabase().select().from(messages);
    await getDatabase()
      .insert(messages)
      .values(
        Array.from({ length: recordMessages }, (_, index) => ({
          conversationId: first?.conversationId ?? "",
          requestId: first?.requestId ?? null,
          channel: "EMAIL" as const,
          direction: "INBOUND" as const,
          sender: bruno,
          raw: {},
          externalId: `more-${index}`,
          bodyText: `Suite ${index}`,
          sentAt: new Date(Date.UTC(2026, 11, 1) + index),
        })),
      );
    const cookie = await signIn();
    const read = async (query: string) =>
      (await app.request(`/requests/${reference}${query}`, { headers: { cookie } })).text();

    const latest = await read("");
    const oldest = await read("?page=2");

    expect(latest).toContain(`Suite ${recordMessages - 1}`);
    expect(latest).not.toContain("<pre>Premier message</pre>");
    expect(latest).toContain(`<a href="/requests/${reference}?page=2">Plus anciens</a>`);
    expect(oldest).toContain("<pre>Premier message</pre>");
    expect(oldest).toContain(`<a href="/requests/${reference}?page=1">Plus récents</a>`);
    expect(await read("?page=abc")).toBe(latest);
  });

  it("answers not found for an unknown request", async () => {
    const cookie = await signIn();

    const unknown = await app.request("/requests/REQ-9999", { headers: { cookie } });
    expect(unknown.status).toBe(404);
    // In French, with the navigation, so the person can go on.
    const page = await unknown.text();
    expect(page).toContain("<h1>Demande introuvable</h1>");
    expect(page).toContain('<a href="/review"');
    expect((await app.request("/requests/nothing", { headers: { cookie } })).status).toBe(404);
  });

  it("forbids scripts of other sites, framing and caching of pages", async () => {
    const cookie = await signIn();

    const response = await app.request("/", { headers: { cookie } });

    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self';");
    // The script only fetches pages of the site itself.
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self';");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain('<script src="/app.js" defer></script>');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("is ready when the database answers", async () => {
    expect((await app.request("/ready")).status).toBe(200);
  });

  it("asks the database once for a burst of readiness checks", async () => {
    let queries = 0;
    const db = getAppDatabase();
    const counted = new Proxy(db, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (property === "execute" && typeof value === "function") {
          return (...args: unknown[]) => {
            queries += 1;
            return Reflect.apply(value, target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const watched = createWebApp({ db: counted, timeZone: "Europe/Paris" });

    const answers = await Promise.all(
      Array.from({ length: 50 }, async () => watched.request("/ready")),
    );

    expect(answers.every((answer) => answer.status === 200)).toBe(true);
    expect(queries).toBe(1);
  });

  it("serves the stylesheet, the script, the icon and the health check without a session", async () => {
    expect((await app.request("/app.css")).headers.get("content-type")).toContain("text/css");
    const script = await app.request("/app.js");
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(await script.text()).toContain('getElementById("results")');
    const icon = await app.request("/favicon.svg");
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect(await icon.text()).toMatch(/^<svg /);
    expect(await (await app.request("/login")).text()).toContain('href="/favicon.svg"');
    expect(await (await app.request("/health")).text()).toBe("ok");
  });
});

const open = async (path: string, cookie: string) =>
  (await app.request(path, { headers: { cookie } })).text();

// What a browser sends of the form that treats a request, when nothing is changed in it.
function treatmentForm(page: string): Record<string, string> {
  const form = /<form method="post" action="[^"]+\/review">.*?<\/form>/s.exec(page)?.[0] ?? "";
  const hidden = form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g);
  const lists = form.matchAll(/<select name="([^"]+)">(.*?)<\/select>/gs);
  return Object.fromEntries([
    ...[...hidden].map(([, name = "", value = ""]) => [name, value]),
    ...[...lists].map(([, name = "", list = ""]) => [
      name,
      /<option value="([^"]*)" selected/.exec(list)?.[1] ?? "",
    ]),
  ]);
}

// Another message of Bruno in the request.
async function addMessage(reference: string, bodyText: string): Promise<string> {
  const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText });
  const turn = await prepareTurn(getAppDatabase(), {
    messageId,
    trust: "VERIFIED",
    channelAddress: null,
  });
  await addMessageToRequest(getAppDatabase(), classified(turn), { reference });
  return messageId;
}

// A request of Bruno that the comparison found close to another one.
async function possibleDuplicate(original: string): Promise<string> {
  const { turn, reference } = await fileForBruno("Le bouton du portail ne marche plus.");
  await linkSimilarRequest(getDatabase(), turn, {
    judge: () => Promise.resolve({ reference: original, confidence: 0.9 }),
    embedder: testEmbedder,
    onEmbedderError: (error) => {
      throw error;
    },
  });
  return reference;
}

const flood = async (sender: string, limit: "SENDER" | "SHARED") => {
  const messageId = await storeMessage(getDatabase(), { sender, bodyText: "Encore." });
  const turn = await prepareTurn(getAppDatabase(), {
    messageId,
    trust: "VERIFIED",
    channelAddress: null,
  });
  const message = await unclassifiedTurn(getAppDatabase(), turn);
  await fileMessageBeyondLimit(getAppDatabase(), message, "VERIFIED", limit);
};

describe("actions", () => {
  it("validates a request with corrections, recorded as done by the person", async () => {
    const cookie = await signIn();
    const reference = await requestToReview();

    const response = await post(
      `/requests/${reference}/review`,
      { type: "BUG", priority: "HIGH", projectKey: "SHOP", status: "NEW" },
      { cookie },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/requests/${reference}?done=reviewed`);
    const reviewed = await record(reference);
    expect(reviewed).toMatchObject({
      needsReview: false,
      type: "BUG",
      priority: "HIGH",
      projectKey: "SHOP",
    });
    expect(reviewed.history.at(-1)).toMatchObject({
      type: "REVIEWED",
      actorType: "HUMAN",
      actorName: "Dana Support",
    });
    const page = await (
      await app.request(response.headers.get("location") ?? "", { headers: { cookie } })
    ).text();
    expect(page).toContain("Enregistré : la demande est à jour.");
  });

  it("refuses a review of a request that changed since the page was opened, and shows it again", async () => {
    const cookie = await signIn();
    const reference = await requestToReview();
    const page = await (
      await app.request(`/requests/${reference}`, { headers: { cookie } })
    ).text();
    const version = /name="version" value="([^"]+)"/.exec(page)?.[1] ?? "";
    // Meanwhile, the agent adds a message to the request.
    await getDatabase().update(requests).set({ summary: "Un nouveau message est arrivé" });

    const response = await post(
      `/requests/${reference}/review`,
      { type: "BUG", status: "CLOSED", version },
      { cookie },
    );

    expect(version).not.toBe("");
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("La demande a changé pendant que vous la consultiez");
    expect(await record(reference)).toMatchObject({ status: "NEW", needsReview: true });
  });

  it("refuses a review with an unknown project", async () => {
    const cookie = await signIn();
    const reference = await requestToReview();

    const response = await post(
      `/requests/${reference}/review`,
      { projectKey: "NOPE" },
      { cookie },
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Projet inconnu.");
    expect((await record(reference)).needsReview).toBe(true);
  });

  it("marks a request as a duplicate of another one", async () => {
    const cookie = await signIn();
    const original = await portalRequest("Le portail plante.");
    const repeated = await portalRequest("Le portail plante encore.");

    const response = await post(
      `/requests/${repeated}/duplicate`,
      { duplicateOf: original.toLowerCase() },
      { cookie },
    );

    expect(response.status).toBe(303);
    // It keeps its reference and stays open as long as its original.
    expect(await record(repeated)).toMatchObject({
      status: "NEW",
      duplicateOf: original,
      duplicateConfirmed: true,
    });
    const [ofRepeated, ofOriginal, list] = await Promise.all([
      open(`/requests/${repeated}?done=duplicate`, cookie),
      open(`/requests/${original}`, cookie),
      open("/", cookie),
    ]);
    expect(ofRepeated).toContain("Demande marquée comme doublon : elle suit la demande");
    expect(ofRepeated).not.toContain('name="status"');
    expect(ofOriginal).toContain("Signalé aussi dans");
    expect(ofOriginal).toMatch(new RegExp(`>${repeated}</a> · Bruno Leroy`));
    expect(list).not.toContain(repeated);
  });

  it("asks a person whether a possible duplicate is one, and tells how many reported it", async () => {
    const cookie = await signIn();
    const original = await requestToReview();
    const repeated = await possibleDuplicate(original);

    const asked = await open(`/requests/${repeated}`, cookie);
    const ofOriginal = await open(`/requests/${original}`, cookie);
    const fields = {
      version: /name="version" value="([^"]+)"/.exec(asked)?.[1] ?? "",
      duplicateOf: /name="duplicateOf" value="([^"]+)"/.exec(asked)?.[1] ?? "",
    };
    const response = await post(`/requests/${repeated}/duplicate`, fields, { cookie });

    // The question comes before the form that validates the request.
    expect(asked.indexOf("C'est un doublon")).toBeGreaterThan(0);
    expect(asked.indexOf("C'est un doublon")).toBeLessThan(asked.indexOf("Traiter la demande"));
    expect(asked).toContain("Ce n'est pas un doublon");
    expect(ofOriginal).toContain("(à confirmer)");
    expect(response.status).toBe(303);
    expect((await record(repeated)).duplicateConfirmed).toBe(true);
    expect(await open("/", cookie)).toContain("Signalé par 2 personnes");
  });

  it("separates a request from the one it does not repeat", async () => {
    const cookie = await signIn();
    const original = await requestToReview();
    const repeated = await possibleDuplicate(original);

    const response = await post(`/requests/${repeated}/not-duplicate`, {}, { cookie });

    expect(response.headers.get("location")).toBe(`/requests/${repeated}?done=notDuplicate`);
    expect(await record(repeated)).toMatchObject({ duplicateOf: null, needsReview: false });
    expect(await open(`/requests/${repeated}`, cookie)).toContain("Doublon écarté");
    const again = await post(`/requests/${repeated}/not-duplicate`, {}, { cookie });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("Cette demande n&#39;est pas un doublon.");
    const unknown = await post("/requests/REQ-9999/not-duplicate", {}, { cookie });
    expect(unknown.status).toBe(404);
  });

  it("refuses to give a confirmed duplicate a status of its own", async () => {
    const cookie = await signIn();
    const original = await requestToReview();
    const repeated = await possibleDuplicate(original);
    await post(`/requests/${repeated}/duplicate`, { duplicateOf: original }, { cookie });

    const refused = await post(`/requests/${repeated}/review`, { status: "RESOLVED" }, { cookie });

    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("elle suit le statut de la demande");
    expect((await record(repeated)).status).toBe("NEW");
  });

  it("moves a message filed in the wrong request to a new one", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    expect(await open(`/requests/${reference}`, cookie)).not.toContain("Déplacer ce message");
    const misplaced = await addMessage(reference, "Et la facture de mai est fausse.");
    const page = await open(`/requests/${reference}`, cookie);

    const response = await post(
      `/requests/${reference}/messages/${misplaced}/move`,
      { to: "", version: /name="version" value="([^"]+)"/.exec(page)?.[1] ?? "" },
      { cookie },
    );

    expect(page).toContain(`action="/requests/${reference}/messages/${misplaced}/move"`);
    expect(response.headers.get("location")).toBe("/requests/REQ-0002?done=moved");
    expect((await record("REQ-0002")).messages).toMatchObject([{ id: misplaced }]);
    expect(await open("/review", cookie)).toContain("Créée à partir d&#39;un message déplacé");
    expect(await open(`/requests/${reference}`, cookie)).toContain("vers : REQ-0002");
  });

  it("says why a message cannot be moved", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const [only] = (await record(reference)).messages;
    const ofAlice = await requestToReview();
    const move = async (message: string, to: string, version?: string) => {
      const path = `/requests/${reference}/messages/${message}/move`;
      const response = await post(path, version === undefined ? { to } : { to, version }, {
        cookie,
      });
      return `${response.status} ${await response.text()}`;
    };

    expect(await move(only?.id ?? "", "")).toMatch(/^400 .*seul message reçu/s);
    const second = await addMessage(reference, "Encore.");
    expect(await move(second, ofAlice)).toMatch(/^400 .*celle d&#39;une autre personne/s);
    expect(await move(second, "REQ-9999")).toMatch(/^400 .*destination introuvable/s);
    expect(await move(second, "42")).toMatch(/^400 .*Référence invalide/s);
    expect(await move(second, "", new Date(0).toISOString())).toMatch(/^409 /);
    expect((await record(reference)).messages).toHaveLength(2);
  });

  it("closes at once what a flood left in the queue, apart from those who did nothing wrong", async () => {
    const cookie = await signIn();
    const kept = await requestToReview();
    await flood("eve@evil.example", "SENDER");
    await flood("paul@shop.example", "SHARED");
    const queue = await open("/review", cookie);
    const seenAt = /name="seenAt" value="([^"]+)"/.exec(queue)?.[1] ?? "";
    const close = (form: Record<string, string>) =>
      post("/review/close-gathered", form, { cookie });

    expect(queue).toContain("1 demande vient de personnes");
    expect(queue).toContain("Un vrai client peut être");
    const response = await close({ seenAt, limit: "SENDER" });

    expect(response.headers.get("location")).toBe("/review?closed=1");
    const after = await open("/review?closed=1", cookie);
    expect(after).toContain("1 demande fermée.");
    expect(after).toContain(kept);
    expect(after).not.toContain('value="SENDER"');
    expect(after).toContain('value="SHARED"');
    expect((await close({ seenAt })).status).toBe(400);
    expect((await close({ limit: "SENDER" })).status).toBe(400);
  });

  it("refuses to mark as a duplicate a request that changed since the page was opened", async () => {
    const cookie = await signIn();
    const original = await portalRequest("Le portail plante.");
    const repeated = await portalRequest("Le portail plante encore.");

    const response = await post(
      `/requests/${repeated}/duplicate`,
      { duplicateOf: original, version: new Date(0).toISOString() },
      { cookie },
    );

    expect(response.status).toBe(409);
    const shownAgain = await response.text();
    expect(shownAgain).toContain("La demande a changé pendant que vous la consultiez");
    expect(shownAgain).toContain(`value="${original}"`);
    expect((await record(repeated)).duplicateOf).toBeNull();
  });

  it("refuses to mark a request as its own duplicate or of an unknown one", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");

    const itself = await post(
      `/requests/${reference}/duplicate`,
      { duplicateOf: reference },
      { cookie },
    );
    const unknown = await post(
      `/requests/${reference}/duplicate`,
      { duplicateOf: "REQ-9999" },
      { cookie },
    );
    const malformed = await post(
      `/requests/${reference}/duplicate`,
      { duplicateOf: "42" },
      { cookie },
    );

    expect([itself.status, unknown.status, malformed.status]).toEqual([400, 400, 400]);
    expect((await record(reference)).duplicateOf).toBeNull();
  });

  it("refuses an original that is itself a duplicate, and says which to choose", async () => {
    const cookie = await signIn();
    const original = await portalRequest("Le portail plante.");
    const repeated = await portalRequest("Le portail plante encore.");
    await post(`/requests/${repeated}/duplicate`, { duplicateOf: original }, { cookie });

    const response = await post(
      `/requests/${original}/duplicate`,
      { duplicateOf: repeated },
      { cookie },
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("elle-même un doublon : indiquez la demande");
    expect((await record(original)).duplicateOf).toBeNull();
  });

  it("changes the status of a request", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");

    const response = await post(
      `/requests/${reference}/review`,
      { status: "IN_PROGRESS" },
      { cookie },
    );

    expect(response.status).toBe(303);
    const changed = await record(reference);
    expect(changed.status).toBe("IN_PROGRESS");
    expect(changed.history.at(-1)).toMatchObject({
      type: "STATUS_CHANGED",
      actorName: "Dana Support",
      data: { from: "NEW", to: "IN_PROGRESS" },
    });
    const page = await (
      await app.request(`/requests/${reference}`, { headers: { cookie } })
    ).text();
    expect(page).toContain("Nouvelle → En cours");
    expect(page).toContain("type : Bug");
    expect(page).toContain("priorité : Haute");
  });

  it("has one list of statuses and one button to save", async () => {
    const cookie = await signIn();
    const page = await open(`/requests/${await requestToReview()}`, cookie);

    expect(page.match(/name="status"/g)).toHaveLength(1);
    expect(page.match(/>Enregistrer</g)).toHaveLength(1);
    expect(page).not.toContain("Changer le statut");
  });

  it("saves the status chosen on a page left open while a message arrived", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const page = await open(`/requests/${reference}`, cookie);
    await addMessage(reference, "Où en est ma demande ?");

    const fields = { ...treatmentForm(page), status: "IN_PROGRESS" };
    const response = await post(`/requests/${reference}/review`, fields, { cookie });

    expect(response.headers.get("location")).toBe(`/requests/${reference}?done=unread`);
    expect((await record(reference)).status).toBe("IN_PROGRESS");
  });

  it("tells that a request still waits when a message arrived meanwhile", async () => {
    const cookie = await signIn();
    const reference = await requestToReview();
    const page = await open(`/requests/${reference}`, cookie);
    await getDatabase().update(requests).set({ summary: "Un nouveau message est arrivé" });

    const fields = { ...treatmentForm(page), status: "IN_PROGRESS" };
    const response = await post(`/requests/${reference}/review`, fields, { cookie });

    expect(response.headers.get("location")).toBe(`/requests/${reference}?done=unread`);
    expect(await open(`/requests/${reference}?done=unread`, cookie)).toContain(
      "La demande a reçu du nouveau pendant que vous la consultiez",
    );
    expect(await record(reference)).toMatchObject({ status: "IN_PROGRESS", needsReview: true });
  });

  it("does not undo what changed meanwhile in the fields left alone", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    await post(`/requests/${reference}/review`, { status: "WAITING_FOR_INFO" }, { cookie });
    const page = await open(`/requests/${reference}`, cookie);
    // The answer of the sender puts the request back among the new ones.
    await addMessage(reference, "Voici la réponse.");
    const { status } = await record(reference);

    const fields = { ...treatmentForm(page), type: "EVOLUTION" };
    await post(`/requests/${reference}/review`, fields, { cookie });

    expect(status).toBe("NEW");
    expect(await record(reference)).toMatchObject({ status: "NEW", type: "EVOLUTION" });
  });

  it("keeps the choices on the page when a colleague acted meanwhile", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const page = await open(`/requests/${reference}`, cookie);
    await post(`/requests/${reference}/review`, { type: "EVOLUTION" }, { cookie });

    const fields = { ...treatmentForm(page), status: "IN_PROGRESS" };
    const refused = await post(`/requests/${reference}/review`, fields, { cookie });
    const shownAgain = await refused.text();

    expect(refused.status).toBe(409);
    expect(shownAgain).toContain("Vos choix sont gardés mais pas encore enregistrés");
    expect((await record(reference)).status).toBe("NEW");
    // The page shows the choice of the person and the change of the colleague: one click saves.
    const again = treatmentForm(shownAgain);
    expect(again).toMatchObject({ status: "IN_PROGRESS", type: "EVOLUTION" });
    const saved = await post(`/requests/${reference}/review`, again, { cookie });
    expect(saved.status).toBe(303);
    expect(await record(reference)).toMatchObject({ status: "IN_PROGRESS", type: "EVOLUTION" });
  });

  it("keeps the choice to close when a message arrived meanwhile, and closes at the second click", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const page = await open(`/requests/${reference}`, cookie);
    await addMessage(reference, "Encore une chose.");

    const fields = { ...treatmentForm(page), status: "CLOSED" };
    const refused = await post(`/requests/${reference}/review`, fields, { cookie });
    const again = treatmentForm(await refused.text());
    const statusBefore = (await record(reference)).status;
    const closed = await post(`/requests/${reference}/review`, again, { cookie });

    expect(refused.status).toBe(409);
    expect(statusBefore).toBe("NEW");
    expect(again).toMatchObject({ status: "CLOSED" });
    expect(closed.status).toBe(303);
    expect((await record(reference)).status).toBe("CLOSED");
  });

  it("explains why the status chosen is refused once a colleague confirmed a duplicate", async () => {
    const cookie = await signIn();
    const original = await requestToReview();
    const repeated = await possibleDuplicate(original);
    const page = await open(`/requests/${repeated}`, cookie);
    await post(`/requests/${repeated}/duplicate`, { duplicateOf: original }, { cookie });

    const fields = { ...treatmentForm(page), status: "RESOLVED" };
    const refused = await post(`/requests/${repeated}/review`, fields, { cookie });

    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("elle suit le statut de la demande");
  });

  it("does not present the values of a page of the previous version as choices", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");
    const { updatedAt } = await record(reference);
    await addMessage(reference, "Encore une chose.");

    const fields = { version: updatedAt, status: "WAITING_FOR_INFO", type: "EVOLUTION" };
    const refused = await post(`/requests/${reference}/review`, fields, { cookie });

    expect(refused.status).toBe(409);
    expect(treatmentForm(await refused.text())).toMatchObject({ status: "NEW", type: "BUG" });
  });

  it("refuses an unknown status", async () => {
    const cookie = await signIn();
    const reference = await portalRequest("Le portail plante.");

    const response = await post(`/requests/${reference}/review`, { status: "DONE" }, { cookie });

    expect(response.status).toBe(400);
  });
});

describe("attachments", () => {
  const storageRef = "0b4c1f9e-5c43-4c1d-9d8e-2f3a4b5c6d7e";

  // A request whose first message carries a file stored by the widget, and one only described.
  async function requestWithFiles() {
    const reference = await portalRequest("Le bouton Valider ne répond plus.");
    const [message] = await getDatabase().select({ id: messages.id }).from(messages);
    const [stored, described] = await getDatabase()
      .insert(attachments)
      .values([
        {
          messageId: message?.id ?? "",
          filename: "capture écran.png",
          contentType: "image/png",
          sizeBytes: 4,
          storageRef,
        },
        {
          messageId: message?.id ?? "",
          filename: "devis.pdf",
          contentType: "application/pdf",
          sizeBytes: 9,
        },
      ])
      .returning({ id: attachments.id });
    const folder = await mkdtemp(join(tmpdir(), "attachments-"));
    await writeFile(join(folder, storageRef), "PNG!");
    return { reference, folder, stored: stored?.id ?? "", described: described?.id ?? "" };
  }

  it("reports a folder it cannot read as an error, not as a missing file", async () => {
    const files = await requestWithFiles();
    const errors: Error[] = [];
    // A file where the folder should be: reading inside it fails with ENOTDIR.
    app = createWebApp({
      db: getAppDatabase(),
      timeZone: "Europe/Paris",
      attachmentsDir: join(files.folder, storageRef),
      onError: (error) => errors.push(error),
    });
    const cookie = await signIn();

    const response = await app.request(`/attachments/${files.stored}`, { headers: { cookie } });

    expect(response.status).toBe(500);
    expect(await response.text()).toContain("Une erreur s&#39;est produite");
    expect(errors).toHaveLength(1);
  });

  it("opens a stored image in a tab of its own, and links it from the request", async () => {
    const files = await requestWithFiles();
    app = createWebApp({
      db: getAppDatabase(),
      timeZone: "Europe/Paris",
      attachmentsDir: files.folder,
    });
    const cookie = await signIn();

    const response = await app.request(`/attachments/${files.stored}`, { headers: { cookie } });
    const page = await (
      await app.request(`/requests/${files.reference}`, { headers: { cookie } })
    ).text();

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("PNG!");
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-disposition")).toBe(
      `inline; filename="capture _cran.png"; filename*=UTF-8''capture%20%C3%A9cran.png`,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page).toContain(
      `<a href="/attachments/${files.stored}" target="_blank" rel="noopener">capture écran.png</a>`,
    );
    expect(page).not.toContain(`href="/attachments/${files.described}"`);
  });

  it.each(["application/pdf", "text/plain", "text/html", "image/svg+xml"])(
    "only lets the team download a stored file of type %s",
    async (contentType) => {
      const files = await requestWithFiles();
      await getDatabase().update(attachments).set({ contentType });
      app = createWebApp({
        db: getAppDatabase(),
        timeZone: "Europe/Paris",
        attachmentsDir: files.folder,
      });
      const cookie = await signIn();

      const response = await app.request(`/attachments/${files.stored}`, { headers: { cookie } });
      const page = await (
        await app.request(`/requests/${files.reference}`, { headers: { cookie } })
      ).text();

      expect(response.headers.get("content-disposition")).toMatch(/^attachment; /);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(page).toContain(`<a href="/attachments/${files.stored}">capture écran.png</a>`);
    },
  );

  it("finds no file without a session, for a file only described, or without the folder", async () => {
    const files = await requestWithFiles();
    app = createWebApp({
      db: getAppDatabase(),
      timeZone: "Europe/Paris",
      attachmentsDir: files.folder,
    });
    const cookie = await signIn();

    expect((await app.request(`/attachments/${files.stored}`)).status).toBe(303);
    expect(
      (await app.request(`/attachments/${files.described}`, { headers: { cookie } })).status,
    ).toBe(404);
    expect((await app.request("/attachments/not-an-id", { headers: { cookie } })).status).toBe(404);
    app = createWebApp({ db: getAppDatabase(), timeZone: "Europe/Paris" });
    expect(
      (await app.request(`/attachments/${files.stored}`, { headers: { cookie } })).status,
    ).toBe(404);
  });
});
