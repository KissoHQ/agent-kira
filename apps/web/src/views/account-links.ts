import type { OpenStaffLink } from "@request-agent/core";
import { html } from "hono/html";

import { type Fragment, page, passwordField } from "./layout.ts";

// The pages with which a person gets into their account by email, without being signed in: the first
// administrator, a person invited, and someone who forgot their password.

const backToSignIn = html`<p class="muted"><a href="/login">← Retour à la connexion</a></p>`;

const errorOf = (error: string | undefined) =>
  error === undefined ? "" : html`<p class="error" role="alert">${error}</p>`;

function card(title: string, body: Fragment): Fragment {
  return page(
    title,
    html`<section class="sign-in">
      <h1>${title}</h1>
      ${body} ${backToSignIn}
    </section>`,
  );
}

// Where a person asks for a link.
export type LinkRequest = "password" | "first-admin";
const requests = {
  password: {
    title: "Mot de passe oublié",
    action: "/forgot-password",
    text: "Indiquez votre e-mail : vous recevrez un lien pour choisir un nouveau mot de passe.",
    sent: "Si un compte existe avec cet e-mail, un lien vient de partir. Il est valable une heure.",
  },
  "first-admin": {
    title: "Créer le compte administrateur",
    action: "/first-admin",
    text: "Indiquez l'e-mail prévu pour l'administrateur à l'installation de KIRA : vous recevrez un lien pour créer le compte.",
    sent: "Si cet e-mail est celui prévu pour l'administrateur, un lien vient de partir. Il est valable une heure.",
  },
} as const;

export function linkRequestPage(kind: LinkRequest, error?: string): Fragment {
  const { title, action, text } = requests[kind];
  return card(
    title,
    html`<p class="muted">${text}</p>
      ${errorOf(error)}
      <form method="post" action="${action}">
        <label>
          E-mail
          <input type="email" name="email" maxlength="254" autocomplete="username" required />
        </label>
        <button class="primary" type="submit">Recevoir le lien</button>
      </form>`,
  );
}

// The same page whether the account exists or not.
export const linkSentPage = (kind: LinkRequest): Fragment =>
  card(
    "Regardez vos e-mails",
    html`<p>${requests[kind].sent}</p>
      <p class="muted">
        Rien reçu après quelques minutes ? Regardez dans les courriers indésirables, puis vérifiez
        l'adresse et recommencez. Vous pouvez recevoir trois liens par heure : ceux déjà reçus
        marchent encore.
      </p>`,
  );

// Why no link can be asked for here, and what to do about it.
export const noLinkPage = (kind: LinkRequest, text: string): Fragment =>
  card(requests[kind].title, html`<p>${text}</p>`);

const choices = {
  FIRST_ADMIN: { title: "Créer le compte administrateur", button: "Créer mon compte" },
  INVITATION: { title: "Créer votre compte", button: "Créer mon compte" },
  NEW_PASSWORD: { title: "Nouveau mot de passe", button: "Changer mon mot de passe" },
} as const;

// Where the link of an email leads: the person chooses their password. The form goes to the address
// of the page itself, which holds the token.
export function choosePasswordPage(link: OpenStaffLink, name = "", error?: string): Fragment {
  const { title, button } = choices[link.purpose];
  return card(
    title,
    html`${errorOf(error)}
      <form method="post">
        <label>
          E-mail
          <input type="email" value="${link.email}" autocomplete="username" readonly />
        </label>
        ${
          link.purpose === "FIRST_ADMIN"
            ? html`<label>
                Votre nom
                <input name="name" value="${name}" maxlength="120" autocomplete="name" required />
              </label>`
            : ""
        }
        ${passwordField("password", "Mot de passe")} ${passwordField("repeat", "Encore une fois")}
        <button class="primary" type="submit">${button}</button>
      </form>`,
  );
}

export const endedLinkPage = (firstAdmin: boolean): Fragment =>
  card(
    "Ce lien ne fonctionne plus",
    html`<p>
        Vous venez de choisir votre mot de passe ? Il est enregistré :
        <a href="/login">connectez-vous</a>.
      </p>
      <p>Sinon, ce lien a déjà servi, il est trop ancien, ou il a été annulé.</p>
      ${
        firstAdmin
          ? html`<p>
              Pour en recevoir un autre :
              <a href="/first-admin">Créer le compte administrateur</a>.
            </p>`
          : html`<p>
              Pour en recevoir un autre : <a href="/forgot-password">Mot de passe oublié</a>, ou
              demandez une nouvelle invitation à votre administrateur.
            </p>`
      }`,
  );
