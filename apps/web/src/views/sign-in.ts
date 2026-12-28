import { html } from "hono/html";

import { type Fragment, page } from "./layout.ts";

// What a person just did with a link received by email, told on the sign-in page.
export const signInNotices = {
  created: "Compte créé. Connectez-vous avec votre mot de passe.",
  password: "Mot de passe changé. Connectez-vous avec le nouveau.",
} as const;
export type SignInNotice = keyof typeof signInNotices;

export interface SignInView {
  error?: string;
  notice?: SignInNotice;
  email?: string;
  next?: string;
  // Nobody manages the team yet.
  firstAdmin?: boolean;
}

export function signInPage(view: SignInView): Fragment {
  const { error, notice, email = "", next = "/", firstAdmin = false } = view;
  return page(
    "Connexion",
    html`<section class="sign-in">
      <h1>Demandes · connexion</h1>
      ${notice === undefined ? "" : html`<p class="notice" role="status">${signInNotices[notice]}</p>`}
      ${error === undefined ? "" : html`<p class="error" role="alert">${error}</p>`}
      <form method="post" action="/login">
        <input type="hidden" name="next" value="${next}" />
        <label>
          E-mail
          <input type="email" name="email" value="${email}" autocomplete="username" required />
        </label>
        <label>
          Mot de passe
          <input type="password" name="password" autocomplete="current-password" required />
        </label>
        <button class="primary" type="submit">Se connecter</button>
      </form>
      <p class="muted"><a href="/forgot-password">Mot de passe oublié ?</a></p>
      ${
        firstAdmin
          ? html`<p class="muted">
              Première utilisation de KIRA ?
              <a href="/first-admin">Créer le compte administrateur</a>
            </p>`
          : ""
      }
    </section>`,
  );
}
