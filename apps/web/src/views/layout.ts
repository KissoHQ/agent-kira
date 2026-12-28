import {
  maxPasswordLength,
  minPasswordLength,
  type ModelAlert,
  type ModelUse,
  type StaffMember,
} from "@request-agent/core";
import { html } from "hono/html";

// Every value placed in a template with ${} is escaped by Hono, including the text of messages
// written by senders: no page builds HTML from strings by hand.
export type Fragment = ReturnType<typeof html>;

export interface ViewContext {
  staff: StaffMember;
  formatDate: (iso: string) => string;
  // What must be known about the models in use, given to the administrators only.
  modelAlerts: ModelAlert[];
  // Since when no email about the accounts could leave, given to the administrators only.
  mailFailingSince?: string;
  // Seconds before the browser asks for the page again, while something in it changes by itself.
  refreshAfterSeconds?: number;
}

// Page of the navigation that is open, marked for the screen readers and the stylesheet.
export type Section = "requests" | "review" | "admin" | "account";

const current = (section: Section, active: Section | undefined) =>
  section === active ? html`aria-current="page"` : "";

// What stops with a model, and the setting that names it, for someone who is not a developer.
const endingModelTexts: Record<ModelUse, { effect: string; setting: string; after: string }> = {
  CHAT: {
    effect:
      "Ensuite, KIRA ne pourra plus lire les messages ni y répondre seule : ils seront enregistrés, mais chacun attendra une personne de l'équipe.",
    setting: "OPENAI_MODEL",
    after: "",
  },
  EMBEDDING: {
    effect:
      "Ensuite, KIRA ne pourra plus chercher dans les articles d'aide, et repérera moins bien les demandes en double.",
    setting: "EMBEDDING_MODEL",
    after: " Les articles d'aide devront ensuite être importés de nouveau.",
  },
};

// The day alone, with no time: the same in every time zone.
const longDate = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "UTC" });

function modelNotice(alert: ModelAlert, formatDate: ViewContext["formatDate"]): Fragment {
  const { use, model } = alert;
  if (alert.kind === "UNCHECKED") {
    return html`<div class="warning" role="status">
      <strong
        >KIRA ne peut plus vérifier si le modèle d'IA ${model} va s'arrêter, depuis le
        ${formatDate(alert.since)}.</strong
      ><br />
      À faire : demander à la personne qui gère le serveur de regarder la date d'arrêt de ce modèle
      sur le site du service, et les journaux de KIRA.
    </div>`;
  }
  const { endsOn, daysLeft } = alert;
  const { effect, setting, after } = endingModelTexts[use];
  const left = daysLeft === 1 ? "demain" : `dans ${daysLeft} jours`;
  return html`<div class="warning" role="status">
    <strong
      >Le modèle d'IA ${model} s'arrête ${left}, le ${longDate.format(new Date(endsOn))}.</strong
    >
    ${effect}<br />
    À faire avant : demander à la personne qui gère le serveur de choisir un autre modèle (réglage
    ${setting}).${after}
  </div>`;
}

const mailNotice = (since: string): Fragment =>
  html`<div class="warning" role="status">
    <strong>KIRA n'arrive plus à envoyer d'e-mails depuis le ${since}.</strong><br />
    Les invitations et les liens « Mot de passe oublié » ne partent pas. À faire :
    <a href="/admin/channels/sending">vérifier la boîte qui les envoie</a>, surtout son mot de
    passe.
  </div>`;

export function page(
  title: string,
  body: Fragment,
  view?: ViewContext,
  active?: Section,
): Fragment {
  const staff = view?.staff;
  return html`<!doctype html>
    <html lang="fr">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        ${
          view?.refreshAfterSeconds === undefined
            ? ""
            : html`<meta http-equiv="refresh" content="${view.refreshAfterSeconds}" />`
        }
        <title>${title} · Demandes</title>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/app.css" />
        <script src="/app.js" defer></script>
      </head>
      <body>
        ${
          staff === undefined
            ? ""
            : html`<header>
                <nav>
                  <a href="/" ${current("requests", active)}>Demandes</a>
                  <a href="/review" ${current("review", active)}>À revoir</a>
                  ${
                    staff.role === "ADMIN"
                      ? html`<a href="/admin/organizations" ${current("admin", active)}
                          >Administration</a
                        >`
                      : ""
                  }
                  <a href="/account" ${current("account", active)}>Mon compte</a>
                </nav>
                <span class="muted">${staff.name ?? staff.email}</span>
                <form method="post" action="/logout">
                  <button type="submit">Se déconnecter</button>
                </form>
              </header>`
        }
        <main>
          ${view?.modelAlerts.map((alert) => modelNotice(alert, view.formatDate)) ?? ""}
          ${view?.mailFailingSince === undefined ? "" : mailNotice(view.formatDate(view.mailFailingSince))}
          ${body}
        </main>
      </body>
    </html>`;
}

// A page for what cannot be shown or done, with a way to go on.
export const problemPage = (title: string, text: string, view?: ViewContext): Fragment =>
  page(
    title,
    html`<h1>${title}</h1>
      <p>${text}</p>
      <p><a href="/">Voir les demandes</a></p>`,
    view,
  );

// The field of a new password.
export const passwordField = (name: string, label: string): Fragment =>
  html`<label>
    ${label} (au moins ${minPasswordLength} caractères)
    <input
      type="password"
      name="${name}"
      minlength="${minPasswordLength}"
      maxlength="${maxPasswordLength}"
      autocomplete="new-password"
      required
    />
  </label>`;

export function options<T extends string>(
  values: readonly T[],
  labels: Record<T, string>,
  selected: string | null | undefined,
): Fragment[] {
  return values.map(
    (value) =>
      html`<option value="${value}" ${value === selected ? "selected" : ""}>
        ${labels[value]}
      </option>`,
  );
}
