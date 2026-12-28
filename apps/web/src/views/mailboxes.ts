import { type ChannelProblem, type EmailOptions, mailPorts } from "@request-agent/core";
import { html } from "hono/html";

import type { ChannelStatus } from "../channel-status.ts";
import { adminPage, confirmField, type Feedback } from "./admin.ts";
import {
  backToChannels,
  keyField,
  noSecret,
  missingSetting,
  outsideLink,
  type SendingState,
  statusBadge,
  tellServer,
  trouble,
  unplugCard,
} from "./channels.ts";
import type { Fragment, ViewContext } from "./layout.ts";

// The two mailboxes of KIRA: the one clients write to, and the one that sends the links to the team.

export type Provider = EmailOptions["provider"];

// What was typed, shown again after a refusal, but for the password.
export type MailboxFields = Partial<Record<"address" | "imapHost" | "smtpHost", string>>;

const providerNames: Record<Provider, string> = { GMAIL: "Gmail", OTHER: "Autre fournisseur" };
const providerTexts: Record<Provider, string> = {
  GMAIL: "Adresse Gmail ou adresse d'entreprise gérée par Google.",
  OTHER: "Toute boîte qui accepte une adresse et un mot de passe.",
};

const choiceOf = (path: string, provider: Provider, current: Provider, text: string): Fragment =>
  html`<a
    class="choice"
    href="${path}?provider=${provider}#account"
    ${provider === current ? html`aria-current="true"` : ""}
  >
    <strong>${providerNames[provider]}</strong><span class="muted">${text}</span>
  </a>`;

const providerChoices = (path: string, current: Provider, texts = providerTexts): Fragment =>
  html`<div class="choices">
    ${choiceOf(path, "GMAIL", current, texts.GMAIL)}
    ${choiceOf(path, "OTHER", current, texts.OTHER)}
    <div class="choice unavailable">
      <strong>Microsoft 365, Outlook</strong><span class="muted">Pas encore possible.</span>
    </div>
  </div>`;

const appPasswordLink = (label: string) =>
  outsideLink("https://myaccount.google.com/apppasswords", label);

const gmailSteps = html`<li>
    <strong>Activez la validation en deux étapes sur ce compte Google.</strong>
    <span class="muted">Google l'exige pour l'étape suivante.</span>
    ${outsideLink("https://myaccount.google.com/security", "Ouvrir la sécurité du compte Google")}
  </li>
  <li>
    <strong>Créez un mot de passe d'application.</strong>
    <span class="muted"
      >C'est un mot de passe de 16 lettres, réservé à KIRA. Le vrai mot de passe du compte ne marche
      pas ici. Sur la page de Google, vérifiez en haut à droite que c'est bien ce compte.</span
    >
    ${appPasswordLink("Créer le mot de passe d'application")}
  </li>`;

const blockedByGoogle = html`<p class="muted">
  Google ne propose pas de mot de passe d'application ? Sur un compte d'entreprise, la personne qui
  gère vos comptes Google peut l'avoir bloqué.
</p>`;

const passwordOf = (provider: Provider, isNew = false): Fragment =>
  provider === "GMAIL"
    ? keyField(
        "password",
        isNew ? "Nouveau mot de passe d'application" : "Mot de passe d'application",
        "16 lettres",
      )
    : keyField(
        "password",
        isNew ? "Nouveau mot de passe de la boîte" : "Mot de passe de la boîte",
        "",
      );

const addressField = (label: string, address: string | undefined, placeholder: string): Fragment =>
  html`<label>
    ${label}
    <input
      type="email"
      name="address"
      value="${address ?? ""}"
      placeholder="${placeholder}"
      maxlength="254"
      autocomplete="off"
      required
    />
  </label>`;

const hostField = (name: string, label: string, value: string | undefined, example: string) =>
  html`<label>
    ${label}
    <input
      name="${name}"
      value="${value ?? ""}"
      placeholder="${example}"
      maxlength="253"
      autocomplete="off"
      required
    />
  </label>`;

export interface EmailPage {
  status: ChannelStatus;
  // The account given in the web interface, but for its password.
  saved: EmailOptions | undefined;
  savedAt: Date | undefined;
  provider: Provider;
  fields: MailboxFields;
  canSave: boolean;
  // Whether another address is being given while the channel is on.
  isChoosing: boolean;
}

const newPassword = "créer un nouveau mot de passe et le coller ci-dessous.";
const wait =
  "rien pour l'instant, KIRA réessaie toute seule. Si cela dure, vérifier que la boîte s'ouvre encore.";
const todo = (provider: Provider | undefined): Record<ChannelProblem, string> => {
  const refused =
    provider === "GMAIL"
      ? "créer un nouveau mot de passe d'application et le coller ci-dessous. Google annule l'ancien quand le mot de passe du compte change."
      : newPassword;
  return {
    KEY_REFUSED: refused,
    SECOND_KEY_REFUSED: refused,
    UNREADABLE: newPassword,
    INVALID_SETTINGS: tellServer,
    UNREACHABLE: wait,
  };
};

export function emailPage(view: ViewContext, page: EmailPage, feedback: Feedback = {}): Fragment {
  const { status, saved, savedAt, canSave, isChoosing } = page;
  const isOff = status.kind === "OFF";
  return adminPage(
    view,
    "channels",
    "E-mail",
    feedback,
    html`${backToChannels}
    ${trouble(
      "EMAIL",
      status,
      view,
      "KIRA ne peut plus lire les e-mails, ou y répondre. Rien n'est perdu : elle reprendra dès que ce sera réparé.",
      todo(saved?.provider),
    )}
    ${
      isOff
        ? ""
        : html`<section class="card">
            <h2>E-mail ${statusBadge(status)}</h2>
            <dl>
              <dt>Adresse</dt>
              <dd>${saved?.address ?? status.label ?? "—"}</dd>
              ${
                saved === undefined
                  ? html`<dt>Réglages</dt>
                      <dd>Donnés à l'installation</dd>`
                  : html`<dt>Fournisseur</dt>
                      <dd>${providerNames[saved.provider]}</dd>
                      <dt>Mot de passe</dt>
                      <dd>Enregistré, jamais réaffiché</dd>`
              }
            </dl>
            ${
              saved !== undefined && canSave
                ? html`${
                      saved.provider === "GMAIL"
                        ? appPasswordLink("Créer un nouveau mot de passe d'application")
                        : ""
                    }
                    <form method="post" action="/admin/channels/email/password">
                      <input type="hidden" name="savedAt" value="${savedAt?.toISOString() ?? ""}" />
                      ${passwordOf(saved.provider, true)} ${confirmField}
                      <button class="primary" type="submit">Tester et remplacer</button>
                    </form>`
                : ""
            }
          </section>`
    }
    ${
      isOff
        ? html`<h2 id="account">Brancher l'e-mail : où est votre adresse ?</h2>
            ${accountChoice(page)}`
        : html`<details ${isChoosing ? "open" : ""}>
            <summary><h2 id="account">Changer d'adresse</h2></summary>
            ${accountChoice(page)}
          </details>`
    }
    ${
      isOff || !canSave
        ? ""
        : unplugCard(
            "/admin/channels/email/unplug",
            "l'e-mail",
            "KIRA ne lira plus cette boîte et le mot de passe enregistré sera effacé.",
          )
    }`,
  );
}

const accountChoice = ({ provider, fields, canSave }: EmailPage): Fragment =>
  html`${providerChoices("/admin/channels/email", provider, {
      ...providerTexts,
      OTHER:
        "Possible, mais KIRA ne peut pas vérifier qui écrit : chaque demande attend votre équipe.",
    })}
    <section class="card">
      <h2>${providerNames[provider]}</h2>
      ${canSave ? accountForm(provider, fields) : noSecret}
      ${provider === "GMAIL" ? blockedByGoogle : ""}
    </section>`;

const accountForm = (provider: Provider, fields: MailboxFields): Fragment =>
  html`<ol class="steps">
      <li>
        <strong>Prenez une adresse réservée à KIRA.</strong>
        <span class="muted"
          >KIRA lit tous les e-mails de cette boîte et y répond. N'utilisez jamais une adresse
          personnelle.</span
        >
      </li>
      ${provider === "GMAIL" ? gmailSteps : ""}
      <li><strong>Remplissez ces cases.</strong></li>
    </ol>
    <form method="post" action="/admin/channels/email">
      <input type="hidden" name="provider" value="${provider}" />
      ${addressField("Adresse réservée à KIRA", fields.address, "demandes@exemple.fr")}
      ${
        provider === "OTHER"
          ? html`${hostField(
              "imapHost",
              `Serveur qui reçoit (IMAP, port ${mailPorts.imap})`,
              fields.imapHost,
              "imap.exemple.fr",
            )}
            ${hostField(
              "smtpHost",
              `Serveur qui envoie (SMTP, port ${mailPorts.smtp})`,
              fields.smtpHost,
              "smtp.exemple.fr",
            )}`
          : ""
      }
      ${passwordOf(provider)}
      <div class="checks">
        <label>
          <input type="checkbox" name="answerUnread" value="true" />
          Répondre aussi aux e-mails non lus qui sont déjà dans la boîte
        </label>
      </div>
      ${confirmField}
      <button class="primary" type="submit">Tester et brancher</button>
    </form>`;

export interface SendingPage extends SendingState {
  // Whether the installation gave one, used when none is given here.
  isInstalled: boolean;
  provider: Provider;
  fields: MailboxFields;
  canSave: boolean;
  hasOrigin: boolean;
}

export function sendingPage(
  view: ViewContext,
  page: SendingPage,
  feedback: Feedback = {},
): Fragment {
  const { mail, isUnreadable, provider, fields, isInstalled } = page;
  return adminPage(
    view,
    "channels",
    "Boîte d'envoi",
    feedback,
    html`${backToChannels}
      <section class="card">
        <h2>Boîte qui écrit à votre équipe</h2>
        <p class="muted">
          Elle envoie les invitations et les liens « Mot de passe oublié ». KIRA ne la lit pas.
        </p>
        ${
          isUnreadable
            ? html`<p class="error" role="alert">
                KIRA ne peut plus lire le mot de passe de la boîte choisie ici.
                ${isInstalled ? "Celle de l'installation envoie à sa place." : "Aucun e-mail ne part."}
                À faire : la donner de nouveau ci-dessous.
              </p>`
            : ""
        }
        <dl>
          <dt>Adresse</dt>
          <dd>${mail === undefined ? "Aucune" : (mail.address ?? "Boîte de l'installation")}</dd>
          ${
            mail === undefined
              ? ""
              : html`<dt>Réglages</dt>
                  <dd>${mail.source === "SITE" ? "Donnés ici" : "Donnés à l'installation"}</dd>`
          }
        </dl>
        ${
          mail?.source === "SITE" || isUnreadable
            ? html`<form method="post" action="/admin/channels/sending/forget">
                ${confirmField}
                <button type="submit">
                  ${isInstalled ? "Revenir à la boîte de l'installation" : "Retirer cette boîte"}
                </button>
              </form>`
            : ""
        }
      </section>
      <h2 id="account">${mail === undefined ? "Brancher une boîte" : "Changer de boîte"}</h2>
      ${providerChoices("/admin/channels/sending", provider)}
      <section class="card">
        <h2>${providerNames[provider]}</h2>
        ${
          !page.canSave
            ? noSecret
            : page.hasOrigin
              ? sendingForm(provider, fields)
              : missingSetting(
                  "WEB_PUBLIC_ORIGIN",
                  "KIRA ne connaît pas sa propre adresse, à écrire dans les liens",
                )
        }
        ${provider === "GMAIL" ? blockedByGoogle : ""}
      </section>`,
  );
}

const sendingForm = (provider: Provider, fields: MailboxFields): Fragment =>
  html`${
      provider === "GMAIL"
        ? html`<ol class="steps">
            ${gmailSteps}
            <li><strong>Remplissez ces cases.</strong></li>
          </ol>`
        : ""
    }
    <form method="post" action="/admin/channels/sending">
      <input type="hidden" name="provider" value="${provider}" />
      ${addressField("Adresse qui envoie", fields.address, "comptes@exemple.fr")}
      ${
        provider === "OTHER"
          ? hostField(
              "smtpHost",
              `Serveur qui envoie (SMTP, port ${mailPorts.smtp})`,
              fields.smtpHost,
              "smtp.exemple.fr",
            )
          : ""
      }
      ${passwordOf(provider)} ${confirmField}
      <button class="primary" type="submit">Tester et changer</button>
    </form>`;
