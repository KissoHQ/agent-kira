import {
  createFirstAdminLink,
  createPasswordLink,
  type Database,
  findStaffLink,
  hasAdministrator,
  type OpenStaffLink,
  passwordInput,
  useStaffLink,
  withdrawLink,
} from "@request-agent/core";
import type { Context, Hono } from "hono";
import { z } from "zod";

import { firstAdminEmail, newPasswordEmail, passwordChangedEmail } from "./account-emails.ts";
import type { WebEnv as Env } from "./app.ts";
import type { MailWatch } from "./mail-watch.ts";
import { type Email, type Mailer, UnconfirmedEmailError } from "./mailer.ts";
import type { CheckQueue } from "./password-checks.ts";
import { createAttemptLimiter, linkRequestLimits } from "./sign-in-limiter.ts";
import {
  choosePasswordPage,
  endedLinkPage,
  type LinkRequest,
  linkRequestPage,
  linkSentPage,
  noLinkPage,
} from "./views/account-links.ts";
import type { Fragment } from "./views/layout.ts";

// How the links of the accounts leave: without it, no email is sent and an administrator gives the
// passwords.
export interface AccountMail {
  send: Mailer["send"];
  // Start of the links. Set by the installation, never read from a request, whose Host header a
  // stranger chooses (OWASP Forgot Password Cheat Sheet).
  origin: string;
  // Whether the mail server signs KIRA in, whoever the next email is for.
  answers: MailWatch["answers"];
}

export const linkAddress = (mail: Pick<AccountMail, "origin">, token: string) =>
  `${mail.origin}/link/${token}`;

export interface AccountLinksDependencies {
  db: Database;
  mail?: AccountMail;
  // The only email that can create the first administrator.
  adminEmail?: string;
  render: (
    c: Context<Env>,
    fragment: Fragment,
    status?: 200 | 400 | 404 | 429 | 503,
  ) => Response | Promise<Response>;
  audit: (event: string) => void;
  passwordChecks: CheckQueue;
  clientAddress: (c: Context<Env>) => string;
  // Work that goes on after the answer. Its failures are logged.
  inBackground: (work: Promise<void>) => void;
  // Called once a person chose their password, so the failures of before no longer keep them out.
  onNewPassword: (email: string) => void;
  onError: (error: unknown) => void;
  databaseAnswers: () => Promise<boolean>;
  // Whether nobody manages the team yet.
  lacksAdmin: () => Promise<boolean>;
}

const emailInput = z.email().max(254).toLowerCase();
const nameInput = z.string().trim().min(1).max(120);

const texts = {
  INVALID_EMAIL: "Indiquez un e-mail valide.",
  INVALID_PASSWORD: "Ce mot de passe est trop court ou trop long.",
  DIFFERENT: "Les deux mots de passe sont différents.",
  NO_NAME: "Indiquez votre nom.",
  BUSY: "Trop de vérifications en cours. Réessayez dans quelques secondes.",
  UNAVAILABLE: "KIRA ne répond pas en ce moment. Réessayez dans quelques minutes.",
  TOO_MANY: "Trop de demandes. Réessayez dans une heure.",
  MAIL_DOWN:
    "KIRA n'arrive pas à envoyer d'e-mails en ce moment : aucun lien n'est parti. Réessayez dans quelques minutes. Si cela dure, prévenez la personne qui gère le serveur.",
  NO_MAIL:
    "KIRA ne peut pas encore envoyer d'e-mails. Demandez un nouveau mot de passe à votre administrateur.",
  HAS_ADMIN:
    "KIRA a déjà un administrateur : demandez-lui une invitation. S'il s'agit de vous, utilisez « Mot de passe oublié ».",
  NO_SETTINGS:
    "Pour créer le compte ici, la personne qui installe KIRA doit d'abord remplir ces réglages : WEB_ADMIN_EMAIL (l'e-mail de l'administrateur) et ceux qui commencent par WEB_SMTP_ (la boîte qui envoie les e-mails).",
} as const;

// What is known of an email once the mail server was asked to send it.
export type Sending = "SENT" | "NOT_SENT" | "UNCONFIRMED";

// Sends a link. One that did not leave is withdrawn, so it neither counts among those of the person nor
// shows as pending. One the mail server may have taken keeps working: the person may receive it. The
// failure of the mail server is the one to tell, whatever the database does.
export async function sendOrWithdraw(
  db: Database,
  mail: AccountMail,
  token: string,
  email: Email,
  onError: (error: unknown) => void,
): Promise<Sending> {
  try {
    await mail.send(email);
    return "SENT";
  } catch (error) {
    onError(error);
    if (error instanceof UnconfirmedEmailError) {
      return "UNCONFIRMED";
    }
    await withdrawLink(db, token).catch(onError);
    return "NOT_SENT";
  }
}

export function registerAccountLinks(app: Hono<Env>, deps: AccountLinksDependencies): void {
  const { db, mail, adminEmail, render } = deps;
  // Apart from the attempts to sign in: asking for a link never stops a person from signing in.
  const addressLimiter = createAttemptLimiter(linkRequestLimits);

  // Creates the link, then sends it. Done after the answer, so its time does not tell whether the
  // email has an account.
  async function sendLink(
    sender: AccountMail,
    email: string,
    create: () => Promise<string | undefined>,
    write: (to: string, link: string) => Email,
  ): Promise<void> {
    const token = await create();
    if (token === undefined) {
      deps.audit(
        `No link sent to ${JSON.stringify(email)}: no account it can serve, or enough links already sent`,
      );
      return;
    }
    const link = write(email, linkAddress(sender, token));
    const sending = await sendOrWithdraw(db, sender, token, link, deps.onError);
    deps.audit(`Link to ${JSON.stringify(email)}: ${sending}`);
  }

  // Reads the email of a form that asks for a link, and answers the same whatever the email is.
  async function answerRequest(
    c: Context<Env>,
    kind: LinkRequest,
    sender: AccountMail,
    start: (email: string) => void,
  ): Promise<Response> {
    const address = deps.clientAddress(c);
    if (!addressLimiter.begin(address).allowed) {
      return render(c, linkRequestPage(kind, texts.TOO_MANY), 429);
    }
    const email = emailInput.safeParse((await c.req.parseBody()).email);
    if (!email.success) {
      return render(c, linkRequestPage(kind, texts.INVALID_EMAIL), 400);
    }
    // The same for every email: nothing could be sent to any of them, so the request does not count.
    if (!(await deps.databaseAnswers())) {
      addressLimiter.giveBack(address);
      return render(c, linkRequestPage(kind, texts.UNAVAILABLE), 503);
    }
    if (!(await sender.answers())) {
      addressLimiter.giveBack(address);
      return render(c, linkRequestPage(kind, texts.MAIL_DOWN), 503);
    }
    deps.audit(`Link asked for ${JSON.stringify(email.data)} from ${address} (${kind})`);
    start(email.data);
    return render(c, linkSentPage(kind));
  }

  app.get("/forgot-password", (c) =>
    render(
      c,
      mail === undefined ? noLinkPage("password", texts.NO_MAIL) : linkRequestPage("password"),
    ),
  );
  app.post("/forgot-password", async (c) =>
    mail === undefined
      ? render(c, noLinkPage("password", texts.NO_MAIL))
      : answerRequest(c, "password", mail, (email) => {
          deps.inBackground(
            sendLink(mail, email, () => createPasswordLink(db, email), newPasswordEmail),
          );
        }),
  );

  // Why the first administrator cannot be created here, if so.
  const firstAdminRefusal = async () =>
    (await hasAdministrator(db))
      ? texts.HAS_ADMIN
      : mail === undefined || adminEmail === undefined
        ? texts.NO_SETTINGS
        : undefined;
  const firstAdminUnavailable = (c: Context<Env>) =>
    render(c, linkRequestPage("first-admin", texts.UNAVAILABLE), 503);
  app.get("/first-admin", async (c) => {
    if (!(await deps.databaseAnswers())) {
      return firstAdminUnavailable(c);
    }
    const refusal = await firstAdminRefusal();
    return render(
      c,
      refusal === undefined ? linkRequestPage("first-admin") : noLinkPage("first-admin", refusal),
    );
  });
  app.post("/first-admin", async (c) => {
    if (!(await deps.databaseAnswers())) {
      return firstAdminUnavailable(c);
    }
    const refusal = await firstAdminRefusal();
    if (refusal !== undefined || mail === undefined) {
      return render(c, noLinkPage("first-admin", refusal ?? texts.NO_SETTINGS));
    }
    return answerRequest(c, "first-admin", mail, (email) => {
      if (email === adminEmail) {
        deps.inBackground(
          sendLink(mail, email, () => createFirstAdminLink(db, email), firstAdminEmail),
        );
      }
    });
  });

  const ended = async (c: Context<Env>) => render(c, endedLinkPage(await deps.lacksAdmin()), 404);

  // Opening the link changes nothing: mail services open the links of an email on their own.
  app.get("/link/:token", async (c) => {
    const link = await findStaffLink(db, c.req.param("token"), adminEmail);
    return link === undefined ? ended(c) : render(c, choosePasswordPage(link));
  });
  app.post("/link/:token", async (c) => {
    const token = c.req.param("token");
    // Before the hash of the password, which costs much more.
    const link = await findStaffLink(db, token, adminEmail);
    if (link === undefined) {
      return ended(c);
    }
    const form = await c.req.parseBody();
    const givenName = typeof form.name === "string" ? form.name : "";
    const refuse = (error: string, status: 400 | 503 = 400) =>
      render(c, choosePasswordPage(link, givenName, error), status);
    const name = nameInput.safeParse(givenName);
    if (link.purpose === "FIRST_ADMIN" && !name.success) {
      return refuse(texts.NO_NAME);
    }
    const password = passwordInput.safeParse(form.password);
    if (!password.success) {
      return refuse(texts.INVALID_PASSWORD);
    }
    if (form.repeat !== password.data) {
      return refuse(texts.DIFFERENT);
    }
    const outcome = await deps.passwordChecks.run(() =>
      useStaffLink(db, token, { password: password.data, name: name.data }, adminEmail),
    );
    if (!outcome.ran) {
      return refuse(texts.BUSY, 503);
    }
    if (outcome.value === undefined) {
      return ended(c);
    }
    return finish(c, outcome.value);
  });

  // The person signs in as usual with their new password (OWASP: no automatic sign-in).
  function finish(c: Context<Env>, used: OpenStaffLink): Response {
    const { purpose, email } = used;
    deps.audit(`Link used by ${JSON.stringify(email)} from ${deps.clientAddress(c)}: ${purpose}`);
    deps.onNewPassword(email);
    if (purpose !== "NEW_PASSWORD") {
      return c.redirect("/login?done=created", 303);
    }
    if (mail !== undefined) {
      deps.inBackground(mail.send(passwordChangedEmail(email, `${mail.origin}/forgot-password`)));
    }
    return c.redirect("/login?done=password", 303);
  }
}
