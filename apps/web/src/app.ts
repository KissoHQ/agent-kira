import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import {
  addressKey,
  authenticateStaff,
  cachedCheck,
  closeGathered,
  countGathered,
  defaultAttachmentRetentionDays,
  closeSession,
  deviceLifetimeMs,
  deviceOf,
  type Database,
  type ModelAlert,
  findSession,
  getRequestRecord,
  getStoredAttachment,
  hasAdministrator,
  isKnownDevice,
  listChannelStates,
  listModelAlerts,
  listProjects,
  listRequests,
  listRequestsInput,
  listReviewQueue,
  markDuplicate,
  markDuplicateInput,
  moveMessage,
  moveMessageInput,
  openSession,
  pingDatabase,
  readinessCheckPeriodMs,
  rejectDuplicate,
  rejectDuplicateInput,
  reviewRequest,
  reviewRequestInput,
  type Sealer,
  type StaffMember,
  type ToldState,
} from "@request-agent/core";
import type { HttpBindings } from "@hono/node-server";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";

import { type AccountChecks, createAccountChecks } from "./account-checks.ts";
import { registerAccountLinks } from "./account-links.ts";
import { createAccountMail, type InstalledMail } from "./account-mail.ts";
import { registerAdministration } from "./admin.ts";
import { createMailer, type Mailer, type MailerSettings } from "./mailer.ts";
import { createCheckQueue } from "./password-checks.ts";
import {
  type Admission,
  addressLimits,
  createAttemptLimiter,
  accountLimits,
  knownBrowsersLimits,
} from "./sign-in-limiter.ts";
import { dateFormatter } from "./views/labels.ts";
import { opensInTab } from "./views/file-link.ts";
import { icon } from "./views/icon.ts";
import { type Fragment, problemPage, type ViewContext } from "./views/layout.ts";
import { channelNotices } from "./views/channels.ts";
import { type Choices, type Notice, notices, requestPage } from "./views/request.ts";
import { requestListPage, reviewQueuePage } from "./views/requests.ts";
import { script } from "./views/script.ts";
import { signInNotices, signInPage, type SignInView } from "./views/sign-in.ts";
import { stylesheet } from "./views/style.ts";

export interface WebAppOptions {
  db: Database;
  timeZone: string;
  // Behind a reverse proxy, every request comes from the proxy: the address of the person is the
  // last one the proxy added to X-Forwarded-For. Only set it when such a proxy is in front.
  trustProxy?: boolean;
  // Called when a request fails unexpectedly, so the error is logged without being shown.
  onError?: (error: Error) => void;
  // Called for each sign-in, refused or not, and each sign-out, so an attack on the accounts shows
  // in the logs (OWASP Logging Cheat Sheet). Never with a password.
  onAudit?: (event: string) => void;
  // Origin of the interface as people reach it, such as https://kira.example.com. Behind a reverse
  // proxy, the request the interface sees has another origin, and forms would be refused.
  publicOrigin?: string;
  // Folder where the widget writes the files people attach. Without it, no file is downloaded.
  attachmentsDir?: string;
  // Days the daily purge keeps the attached files once their request is over, as told to the team. 7
  // by default.
  attachmentRetentionDays?: number;
  // Sends the links of the accounts by email. Without it, an administrator gives the passwords.
  // An administrator can give another mailbox.
  accountMail?: InstalledMail;
  createMailer?: (settings: MailerSettings) => Mailer;
  // Start of the links sent from that other mailbox. Without it, the pages take none.
  linkOrigin?: string;
  // Encrypts the keys of the accounts that an administrator gives. Without it, the pages take none.
  sealer?: Sealer;
  // Tries these keys before they are saved.
  accountChecks?: AccountChecks;
  // Where the browsers load the widget from, to write the code that a site copies.
  widgetOrigin?: string;
  // The only email that can create the first administrator.
  adminEmail?: string;
  // Called with the work that goes on after an answer, such as an email that leaves. It never fails.
  onBackground?: (work: Promise<void>) => void;
}

export type WebEnv = {
  Bindings: Partial<HttpBindings>;
  Variables: {
    staff: StaffMember;
    sessionToken: string;
    modelAlerts: ModelAlert[];
    channelStates: ToldState[];
  };
};
type Env = WebEnv;

// Sent as __Host-session: the browser then refuses one set by another site of the same domain, or
// for a narrower path, so nobody can make a person work in a session they chose.
const sessionCookie = "session";
const cookiePrefix = "host";
// Tells, after the session ended, that this browser already signed in to an account.
const deviceCookie = "device";
const invalidCredentials = "E-mail ou mot de passe incorrect.";
const busy = "Trop de connexions en cours. Réessayez dans quelques secondes.";
const busyRetryAfterSeconds = 5;
const adminCheckTimeoutMs = 1500;

const tooManyAttempts = (retryAfterMs: number) =>
  `Trop de tentatives. Réessayez dans ${Math.ceil(retryAfterMs / 60_000)} minutes.`;

// The client the request comes from, as the limiter of sign-in attempts counts it: its address,
// or its IPv6 network.
function clientAddress(c: Context<Env>, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (forwarded !== undefined && forwarded !== "") {
      return addressKey(forwarded);
    }
  }
  return addressKey(c.env?.incoming?.socket.remoteAddress ?? "unknown");
}

// A value typed by a person, quoted for the logs: a line break in it cannot write a false line.
const quoted = (value: string) => JSON.stringify(value);

// The forms of the interface are a few short fields. A larger body is refused before it is read,
// so nobody can fill the memory of the server, even without a session.
const maxFormBytes = 64 * 1024;
// No account can have a longer email (RFC 5321), so a longer one is refused without the cost of
// checking a password, and is not kept by the sign-in limiter.
const maxEmailLength = 254;

const signInNotice = z.enum(["created", "password"] satisfies (keyof typeof signInNotices)[]);

const isNotice = (value: string): value is Notice => Object.hasOwn(notices, value);

// The request changed between the moment the person opened it and their action: the page shows it
// again as it is now, so they decide on what they see.
const changedMeanwhile =
  "La demande a changé pendant que vous la consultiez : vérifiez-la ci-dessous, puis recommencez.";
const choicesKept =
  "La demande a changé pendant que vous la consultiez. Vos choix sont gardés mais pas encore enregistrés : vérifiez la demande, puis enregistrez.";

const followsOriginal =
  "Cette demande est un doublon : elle suit le statut de la demande d'origine. Changez celui-ci, ou indiquez que ce n'est pas un doublon.";

const moveErrors = {
  MESSAGE_NOT_FOUND: "Ce message n'est plus dans cette demande.",
  TARGET_NOT_FOUND: "Demande de destination introuvable.",
  ONLY_MESSAGE: "C'est le seul message reçu de cette demande : il ne peut pas être déplacé.",
  OTHER_PERSON:
    "Cette demande est celle d'une autre personne : les messages de deux personnes ne sont jamais mélangés.",
} as const;

const problems = {
  NO_PAGE: { status: 404, title: "Page introuvable", text: "Cette adresse ne mène à aucune page." },
  NO_REQUEST: {
    status: 404,
    title: "Demande introuvable",
    text: "Aucune demande ne porte cette référence.",
  },
  NO_FILE: {
    status: 404,
    title: "Fichier introuvable",
    text: "Ce fichier a été supprimé, ou son contenu n'a pas été gardé.",
  },
  INVALID_FILTERS: {
    status: 400,
    title: "Filtres invalides",
    text: "Un des filtres de cette adresse n'existe pas.",
  },
  INVALID_FORM: {
    status: 400,
    title: "Formulaire invalide",
    text: "Rouvrez la page, puis recommencez.",
  },
  TOO_LARGE: {
    status: 413,
    title: "Formulaire trop long",
    text: "Raccourcissez votre texte, puis recommencez.",
  },
  OTHER_SITE: {
    status: 403,
    title: "Formulaire refusé",
    text: "Il ne vient pas d'une page de cette interface. Rouvrez la page à son adresse habituelle, puis recommencez.",
  },
  FAILURE: {
    status: 500,
    title: "Une erreur s'est produite",
    text: "Réessayez dans un moment. Si l'erreur revient, prévenez la personne qui gère le serveur.",
  },
} as const;

const duplicateErrors = {
  NOT_FOUND: "Demande d'origine introuvable.",
  SAME_REQUEST: "Une demande ne peut pas être le doublon d'elle-même.",
  ORIGINAL_IS_DUPLICATE:
    "Cette demande est elle-même un doublon : indiquez la demande d'origine qu'elle désigne.",
} as const;

// Files are written by the widget under random UUIDs, so a stored name is never a path.
const storageRef = z.uuid();
const closedCount = z.coerce.number().int().min(0).optional().catch(undefined);
const closeGatheredForm = z.object({
  seenAt: z.iso.datetime(),
  limit: z.enum(["SENDER", "SHARED"]),
});
// A page that is not one is the first.
const pageQuery = z.coerce.number().int().min(1).max(100_000).catch(1);

// How the browser takes a file, with its name readable by every browser (RFC 6266 and RFC 8187).
function contentDisposition({ filename, contentType }: { filename: string; contentType: string }) {
  const ascii = filename.replaceAll(/[^\x20-\x7e]|["\\]/g, "_");
  const disposition = opensInTab(contentType) ? "inline" : "attachment";
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

// The content of a stored file, or undefined when it is missing or files are not kept. Any other
// failure, such as a folder the server cannot read, is an error, not a missing file.
async function readStoredFile(
  folder: string | undefined,
  ref: string,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (folder === undefined || !storageRef.safeParse(ref).success) {
    return undefined;
  }
  return readFile(join(folder, ref)).then(
    (buffer) => new Uint8Array(buffer),
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    },
  );
}

// The page to go back to after signing in: only a path of this site, never another site. Browsers
// drop tabs and line breaks from an address, so "/<tab>/evil.example" would lead to another site:
// any control character, space or backslash is refused, and the path must stay on this site once
// read as a URL.
const thisSite = "http://this.site.invalid";
const lastControlCharacter = 0x20;
const deleteCharacter = 0x7f;
// Control characters and the space are single UTF-16 units, so each unit is checked.
const hasControlOrSpace = (value: string) =>
  Array.from({ length: value.length }, (_, index) => value.charCodeAt(index)).some(
    (code) => code <= lastControlCharacter || code === deleteCharacter,
  );
function safeNext(value: string | undefined): string {
  if (
    value === undefined ||
    !/^\/(?![/\\])/.test(value) ||
    value.includes("\\") ||
    hasControlOrSpace(value)
  ) {
    return "/";
  }
  const url = new URL(value, thisSite);
  return url.origin === thisSite ? url.pathname + url.search + url.hash : "/";
}

// Empty form fields leave a value unchanged.
function formValue(form: Record<string, unknown>, name: string): string | undefined {
  const value = form[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function createWebApp(options: WebAppOptions) {
  const { db } = options;
  const emailLimiter = createAttemptLimiter(accountLimits);
  const deviceLimiter = createAttemptLimiter(accountLimits);
  const knownBrowsersLimiter = createAttemptLimiter(knownBrowsersLimits);
  const addressLimiter = createAttemptLimiter(addressLimits);
  const passwordChecks = createCheckQueue();
  const trustProxy = options.trustProxy ?? false;
  const formatDate = dateFormatter(options.timeZone);
  const app = new Hono<Env>();
  const view = (c: Context<Env>): ViewContext => ({
    staff: c.get("staff"),
    formatDate,
    modelAlerts: c.get("modelAlerts"),
    // The pages of the channels tell it themselves, with what to do.
    channelNotices: c.req.path.startsWith("/admin/channels")
      ? []
      : channelNotices(c.get("channelStates"), formatDate),
    mailFailingSince: c.get("staff").role === "ADMIN" ? accountMail.failingSince() : undefined,
  });
  const reportError = (error: unknown) => {
    options.onError?.(error instanceof Error ? error : new Error(String(error)));
  };
  // The pages stay usable when a notice cannot be read.
  const unlessItFails = async <Item>(read: Promise<Item[]>): Promise<Item[]> => {
    try {
      return await read;
    } catch (error) {
      reportError(error);
      return [];
    }
  };
  const render = (
    c: Context<Env>,
    fragment: Fragment,
    status: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503 = 200,
  ) => c.html(fragment, status);
  // With the navigation, once the person is signed in.
  const showProblem = (c: Context<Env>, problem: keyof typeof problems) => {
    const { status, title, text } = problems[problem];
    const isSignedIn = (c.get("staff") as StaffMember | undefined) !== undefined;
    return render(c, problemPage(title, text, isSignedIn ? view(c) : undefined), status);
  };
  const audit = (event: string) => {
    options.onAudit?.(event);
  };
  const inBackground = (work: Promise<void>) => {
    const settled = work.catch(reportError);
    options.onBackground?.(settled);
  };
  const accountMail = createAccountMail({
    db,
    sealer: options.sealer,
    installed: options.accountMail,
    origin: options.linkOrigin,
    createMailer: options.createMailer ?? createMailer,
    onError: reportError,
  });
  // A wrong password of the mailbox shows at once.
  const checkMailbox = async () => {
    await (await accountMail.current())?.answers();
  };
  inBackground(checkMailbox());
  const refuse = async (
    c: Context<Env>,
    admission: Admission & { allowed: false },
    email: string,
    next: string,
  ) => {
    audit(`Sign-in refused for ${quoted(email)}: too many attempts`);
    c.header("Retry-After", String(Math.ceil(admission.retryAfterMs / 1000)));
    return render(
      c,
      await refusedSignIn(tooManyAttempts(admission.retryAfterMs), email, next),
      429,
    );
  };

  // Only the script and stylesheet of this site: nothing inline and no resource from elsewhere
  // (OWASP Secure Headers Project). The script may only fetch pages of this site.
  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    }),
  );
  // Forms are only accepted from pages of this site, checked with the Origin and Sec-Fetch-Site
  // headers that browsers send.
  app.use(csrf(options.publicOrigin === undefined ? {} : { origin: options.publicOrigin }));
  app.use(bodyLimit({ maxSize: maxFormBytes, onError: (c) => showProblem(c, "TOO_LARGE") }));
  app.use(async (c, next) => {
    await next();
    // Pages show private data: browsers and proxies must not keep them.
    if (c.res.headers.get("content-type")?.startsWith("text/html") === true) {
      c.header("Cache-Control", "no-store");
    }
  });

  app.get("/health", (c) => c.text("ok"));
  // Ready only when the database answers, so an orchestrator sends no one to a broken interface.
  // The route is public: the database is asked at most once per period, whatever the requests.
  const databaseAnswers = cachedCheck(() => pingDatabase(db, reportError), readinessCheckPeriodMs);
  app.get("/ready", async (c) =>
    (await databaseAnswers()) ? c.text("ready") : c.text("database unreachable", 503),
  );
  app.get("/app.css", (c) =>
    c.body(stylesheet, 200, { "Content-Type": "text/css; charset=utf-8" }),
  );
  app.get("/favicon.svg", (c) => c.body(icon, 200, { "Content-Type": "image/svg+xml" }));
  app.get("/app.js", (c) =>
    c.body(script, 200, { "Content-Type": "text/javascript; charset=utf-8" }),
  );

  // The last administrator cannot be removed: once there is one, the database is not asked again. The
  // page stays usable when it does not answer, or not soon.
  let hasAdmin = false;
  const lacksAdmin = async (): Promise<boolean> => {
    try {
      const found =
        hasAdmin ||
        (await Promise.race([hasAdministrator(db), setTimeout(adminCheckTimeoutMs, undefined)]));
      hasAdmin ||= found === true;
      return found === false;
    } catch (error) {
      reportError(error);
      return false;
    }
  };
  const refusedSignIn = async (error: string, email: string, next: string) =>
    signInPage({ error, email, next, firstAdmin: await lacksAdmin() });
  app.get("/login", async (c) => {
    const shown: SignInView = {
      notice: signInNotice.safeParse(c.req.query("done")).data,
      next: safeNext(c.req.query("next")),
      firstAdmin: await lacksAdmin(),
    };
    return render(c, signInPage(shown));
  });
  app.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const email = formValue(form, "email") ?? "";
    const password = formValue(form, "password") ?? "";
    const next = safeNext(formValue(form, "next"));
    if (email.length > maxEmailLength) {
      return render(c, await refusedSignIn(invalidCredentials, "", next), 401);
    }
    const address = clientAddress(c, trustProxy);
    const device = getCookie(c, deviceCookie, cookiePrefix) ?? "";
    // A browser that already signed in to this account has attempts of its own, so a stranger who
    // fails on purpose does not lock its owner out (OWASP, device cookies). For the others, both an
    // account and a network address get a few attempts: the first stops guessing one password, the
    // second stops trying a few passwords on every account.
    const isKnown = await isKnownDevice(db, email, device);
    const byAccount = isKnown
      ? { limiter: deviceLimiter, key: device }
      : { limiter: emailLimiter, key: email };
    const together = isKnown
      ? { limiter: knownBrowsersLimiter, key: email }
      : { limiter: addressLimiter, key: address };
    const attempts = isKnown ? [byAccount, together] : [together, byAccount];
    for (const { limiter, key } of attempts) {
      const admission = limiter.begin(key);
      if (!admission.allowed) {
        return refuse(c, admission, email, next);
      }
    }
    const check = await passwordChecks.run(() => authenticateStaff(db, email, password));
    if (!check.ran) {
      // Nothing was checked: the attempt does not count.
      for (const { limiter, key } of attempts) {
        limiter.giveBack(key);
      }
      c.header("Retry-After", String(busyRetryAfterSeconds));
      return render(c, await refusedSignIn(busy, email, next), 503);
    }
    const staff = check.value;
    if (staff === undefined) {
      audit(`Sign-in refused for ${quoted(email)} from ${address}: wrong email or password`);
      return render(c, await refusedSignIn(invalidCredentials, email, next), 401);
    }
    audit(`Signed in: ${quoted(email)} from ${address}`);
    // The attempt of the address is not given back: otherwise someone with an account could
    // alternate one failure and one success, and try passwords on other accounts without limit.
    // Nor are the failures of strangers forgotten when a known browser signs in.
    byAccount.limiter.clear(byAccount.key);
    // A session the browser still held ends: signing in always starts a new one.
    const previous = getCookie(c, sessionCookie, cookiePrefix);
    if (previous !== undefined) {
      await closeSession(db, previous);
    }
    const { token, expiresAt } = await openSession(db, staff.contactId);
    // Browsers keep Secure cookies over https, and on localhost except Safari.
    setCookie(c, sessionCookie, token, {
      prefix: cookiePrefix,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      expires: expiresAt,
    });
    setCookie(c, deviceCookie, deviceOf(token), {
      prefix: cookiePrefix,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: deviceLifetimeMs / 1000,
    });
    return c.redirect(next, 303);
  });

  registerAccountLinks(app, {
    db,
    accountMail: accountMail.current,
    adminEmail: options.adminEmail,
    render,
    audit,
    passwordChecks,
    clientAddress: (c) => clientAddress(c, trustProxy),
    inBackground,
    onNewPassword: (email) => {
      emailLimiter.clear(email);
    },
    onError: reportError,
    databaseAnswers,
    lacksAdmin,
  });

  // Every other page needs an open session.
  app.use(async (c, next) => {
    const token = getCookie(c, sessionCookie, cookiePrefix);
    const staff = token === undefined ? undefined : await findSession(db, token);
    if (token === undefined || staff === undefined) {
      // After signing in again, the person comes back to the page they asked for. A form sent
      // after the session ended cannot be replayed: they come back to the page it was sent from.
      const back =
        c.req.method === "GET" ? new URL(c.req.url).pathname + new URL(c.req.url).search : "/";
      const query = back === "/" ? "" : `?next=${encodeURIComponent(back)}`;
      return c.redirect(`/login${query}`, 303);
    }
    c.set("staff", staff);
    c.set("sessionToken", token);
    const [modelAlerts, channelStates] =
      staff.role === "ADMIN"
        ? await Promise.all([
            unlessItFails(listModelAlerts(db, options.timeZone)),
            unlessItFails(listChannelStates(db)),
          ])
        : [[], []];
    c.set("modelAlerts", modelAlerts);
    c.set("channelStates", channelStates);
    return next();
  });

  app.post("/logout", async (c) => {
    audit(`Signed out: ${quoted(c.get("staff").email ?? "")}`);
    await closeSession(db, c.get("sessionToken"));
    deleteCookie(c, sessionCookie, { prefix: cookiePrefix, path: "/", secure: true });
    return c.redirect("/login", 303);
  });

  app.get("/", async (c) => {
    const filters = listRequestsInput.safeParse(c.req.query());
    if (!filters.success) {
      return showProblem(c, "INVALID_FILTERS");
    }
    const [result, projects] = await Promise.all([
      listRequests(db, filters.data),
      listProjects(db),
    ]);
    return render(c, requestListPage(view(c), filters.data, result, projects));
  });

  app.get("/review", async (c) => {
    const page = pageQuery.parse(c.req.query("page"));
    // Before the queue is read: what arrives after it is not something the person saw.
    const seenAt = new Date();
    const [queue, counts] = await Promise.all([
      listReviewQueue(db, page),
      countGathered(db, seenAt),
    ]);
    const gathered = { counts, seenAt: seenAt.toISOString() };
    const closed = closedCount.parse(c.req.query("closed"));
    return render(c, reviewQueuePage(view(c), queue, gathered, closed));
  });

  app.post("/review/close-gathered", async (c) => {
    const form = closeGatheredForm.safeParse(await c.req.parseBody());
    if (!form.success) {
      return showProblem(c, "INVALID_FORM");
    }
    const { seenAt, limit } = form.data;
    const reviewer = { contactId: c.get("staff").contactId };
    const closed = await closeGathered(db, reviewer, new Date(seenAt), limit);
    return c.redirect(`/review?closed=${closed}`, 303);
  });

  const showRequest = async (
    c: Context<Env>,
    feedback: { notice?: Notice; error?: string; choices?: Choices },
    status: 200 | 400 | 409 = 200,
  ) => {
    const reference = c.req.param("reference") ?? "";
    const [record, projects] = await Promise.all([
      getRequestRecord(db, reference, pageQuery.parse(c.req.query("page"))),
      listProjects(db),
    ]);
    if (record === undefined) {
      return showProblem(c, "NO_REQUEST");
    }
    return render(c, requestPage(view(c), record, projects, feedback), status);
  };

  app.get("/requests/:reference", (c) => {
    const notice = c.req.query("done");
    return showRequest(c, {
      notice: notice !== undefined && isNotice(notice) ? notice : undefined,
    });
  });

  // A file attached through the widget. A PNG or JPEG image opens in a tab of its own. Any other file is
  // downloaded, and none is part of a page of the interface, so a file written by a sender cannot run
  // in it.
  app.get("/attachments/:id", async (c) => {
    const id = z.uuid().safeParse(c.req.param("id"));
    const file = id.success ? await getStoredAttachment(db, id.data) : undefined;
    const content =
      file === undefined
        ? undefined
        : await readStoredFile(options.attachmentsDir, file.storageRef);
    if (file === undefined || content === undefined) {
      return showProblem(c, "NO_FILE");
    }
    return c.body(content, 200, {
      "Content-Type": file.contentType,
      "Content-Disposition": contentDisposition(file),
      "Cache-Control": "no-store",
    });
  });

  // After an action, the browser is sent back to the request, so reloading does not repeat it.
  const done = (c: Context<Env>, reference: string, notice: Notice) =>
    c.redirect(`/requests/${encodeURIComponent(reference)}?done=${notice}`, 303);

  app.post("/requests/:reference/review", async (c) => {
    const form = await c.req.parseBody();
    const changed = (field: string) => {
      const value = formValue(form, field);
      return value === formValue(form, `shown.${field}`) ? undefined : value;
    };
    const choices = {
      type: changed("type"),
      priority: changed("priority"),
      projectKey: changed("projectKey"),
      status: changed("status"),
    };
    const input = reviewRequestInput.safeParse({
      reference: c.req.param("reference"),
      changes: choices,
      version: formValue(form, "version"),
    });
    if (!input.success) {
      return showRequest(c, { error: "Valeurs invalides." }, 400);
    }
    const result = await reviewRequest(db, { contactId: c.get("staff").contactId }, input.data);
    if (!result.ok) {
      if (result.error === "NOT_FOUND") {
        return showProblem(c, "NO_REQUEST");
      }
      if (result.error === "CHANGED") {
        // A page opened before this form existed does not tell what was changed in it.
        const isKnown = form["shown.type"] !== undefined;
        return showRequest(
          c,
          isKnown ? { error: choicesKept, choices } : { error: changedMeanwhile },
          409,
        );
      }
      const error = result.error === "FOLLOWS_ORIGINAL" ? followsOriginal : "Projet inconnu.";
      return showRequest(c, { error, choices }, 400);
    }
    return done(c, result.value.reference, result.value.hasNews ? "unread" : "reviewed");
  });

  app.post("/requests/:reference/duplicate", async (c) => {
    const form = await c.req.parseBody();
    const input = markDuplicateInput.safeParse({
      reference: c.req.param("reference"),
      duplicateOf: formValue(form, "duplicateOf")?.trim().toUpperCase(),
      version: formValue(form, "version"),
    });
    if (!input.success) {
      return showRequest(c, { error: "Référence invalide : écrivez par exemple REQ-0042." }, 400);
    }
    const result = await markDuplicate(db, { contactId: c.get("staff").contactId }, input.data);
    if (!result.ok) {
      const choices = { duplicateOf: input.data.duplicateOf };
      return result.error === "CHANGED"
        ? showRequest(c, { error: changedMeanwhile, choices }, 409)
        : showRequest(c, { error: duplicateErrors[result.error], choices }, 400);
    }
    return done(c, result.value.reference, "duplicate");
  });

  app.post("/requests/:reference/not-duplicate", async (c) => {
    const input = rejectDuplicateInput.safeParse({
      reference: c.req.param("reference"),
      version: formValue(await c.req.parseBody(), "version"),
    });
    if (!input.success) {
      return showRequest(c, { error: "Valeurs invalides." }, 400);
    }
    const result = await rejectDuplicate(db, { contactId: c.get("staff").contactId }, input.data);
    if (!result.ok) {
      if (result.error === "NOT_FOUND") {
        return showProblem(c, "NO_REQUEST");
      }
      return result.error === "CHANGED"
        ? showRequest(c, { error: changedMeanwhile }, 409)
        : showRequest(c, { error: "Cette demande n'est pas un doublon." }, 400);
    }
    return done(c, result.value.reference, "notDuplicate");
  });

  app.post("/requests/:reference/messages/:messageId/move", async (c) => {
    const form = await c.req.parseBody();
    const input = moveMessageInput.safeParse({
      reference: c.req.param("reference"),
      messageId: c.req.param("messageId"),
      to: formValue(form, "to")?.trim().toUpperCase() ?? null,
      version: formValue(form, "version"),
    });
    if (!input.success) {
      return showRequest(c, { error: "Référence invalide : écrivez par exemple REQ-0042." }, 400);
    }
    const result = await moveMessage(db, { contactId: c.get("staff").contactId }, input.data);
    if (!result.ok) {
      if (result.error === "NOT_FOUND") {
        return showProblem(c, "NO_REQUEST");
      }
      return result.error === "CHANGED"
        ? showRequest(c, { error: changedMeanwhile }, 409)
        : showRequest(c, { error: moveErrors[result.error] }, 400);
    }
    // The person continues where the message now is.
    return done(c, result.value.reference, "moved");
  });

  registerAdministration(app, {
    db,
    view,
    render,
    audit,
    passwordChecks,
    accountMail,
    accountChecks: options.accountChecks ?? createAccountChecks({ onError: reportError }),
    sealer: options.sealer,
    linkOrigin: options.linkOrigin,
    widgetOrigin: options.widgetOrigin,
    onError: reportError,
    inBackground,
    attachmentsDir: options.attachmentsDir,
    attachmentRetentionDays: options.attachmentRetentionDays ?? defaultAttachmentRetentionDays,
  });

  app.notFound((c) => showProblem(c, "NO_PAGE"));
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      // The refusal of a form from another site; the others keep their answer.
      return error.status === 403 ? showProblem(c, "OTHER_SITE") : error.getResponse();
    }
    options.onError?.(error);
    return showProblem(c, "FAILURE");
  });

  return app;
}
