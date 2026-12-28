import {
  channel,
  type ChannelLinkRow,
  type ChannelProblem,
  type ProjectRow,
  type ToldState,
} from "@request-agent/core";
import { html } from "hono/html";

import type { AccountMail } from "../account-mail.ts";
import { type ChannelStatus, isPassing } from "../channel-status.ts";
import { actionButton, adminPage, confirmField, type Feedback } from "./admin.ts";
import { badge } from "./badges.ts";
import { channelLabels } from "./labels.ts";
import { type Fragment, options, type ViewContext } from "./layout.ts";

// The channels seen as a whole, and what their pages share.

export type Channel = keyof typeof channelLabels;

// While a channel connects, the page asks again this often.
const refreshSeconds = 5;

export const backToChannels = html`<p><a href="/admin/channels">← Tous les canaux</a></p>`;

// What an administrator reads instead of a form, when the installation lacks what it needs.
export const missingSetting = (name: string, effect: string): Fragment =>
  html`<p class="warning">
    ${effect} : demandez à la personne qui gère le serveur d'ajouter le réglage
    <kbd>${name}</kbd>, expliqué dans le fichier README de KIRA.
  </p>`;
export const noSecret = missingSetting(
  "SETTINGS_SECRET",
  "KIRA ne peut pas encore garder de mot de passe ni de clé ici",
);

// Where a key is typed, never shown again. Browsers ignore "off" on a password: "new-password" keeps
// them from filling in the password of KIRA, which would then be sent to the mail server.
export const keyField = (name: string, label: string, placeholder: string): Fragment =>
  html`<label>
    ${label}
    <input
      type="password"
      name="${name}"
      placeholder="${placeholder}"
      maxlength="500"
      autocomplete="new-password"
      spellcheck="false"
      required
    />
  </label>`;

export const outsideLink = (address: string, label: string, isMain = false): Fragment =>
  html`<a
    class="button ${isMain ? "primary" : ""}"
    href="${address}"
    target="_blank"
    rel="noopener noreferrer"
    >${label} ↗</a
  >`;

// What to do about what only the logs of the server explain.
export const tellServer =
  "prévenir la personne qui gère le serveur : ses journaux disent pourquoi.";

export const unplugCard = (action: string, name: string, effect: string): Fragment =>
  html`<section class="card">
    <h2>Débrancher ${name}</h2>
    <p class="muted">
      ${effect} Les demandes déjà reçues restent, et les messages en attente vont dans « À revoir ».
      Votre équipe répond elle-même à ce qui sera écrit d'ici là : KIRA n'y reviendra pas.
    </p>
    <form method="post" action="${action}">
      ${confirmField}
      <button type="submit">Débrancher</button>
    </form>
  </section>`;

const statusBadges: Record<ChannelStatus["kind"], Fragment> = {
  ON: badge("Branché", "green"),
  OFF: badge("Non branché", "gray"),
  CONNECTING: badge("Connexion en cours", "blue"),
  CHANGING: badge("Changement en cours", "blue"),
  PROBLEM: badge("Ne répond plus", "red"),
  SILENT: badge("État inconnu", "yellow"),
};
export const statusBadge = ({ kind }: ChannelStatus): Fragment => statusBadges[kind];

const invalidSettings = "Un réglage du serveur manque ou est faux";
const problems: Record<Channel, Record<ChannelProblem, string>> = {
  SLACK: {
    KEY_REFUSED: "Slack refuse la première clé",
    SECOND_KEY_REFUSED: "Slack refuse la deuxième clé",
    UNREACHABLE: "KIRA n'arrive pas à joindre Slack",
    UNREADABLE: "KIRA ne peut plus lire les clés enregistrées",
    INVALID_SETTINGS: invalidSettings,
  },
  EMAIL: {
    KEY_REFUSED: "La boîte refuse le mot de passe",
    SECOND_KEY_REFUSED: "La boîte refuse le mot de passe",
    UNREACHABLE: "KIRA n'arrive pas à joindre la boîte",
    UNREADABLE: "KIRA ne peut plus lire le mot de passe enregistré",
    INVALID_SETTINGS: invalidSettings,
  },
  WIDGET: {
    KEY_REFUSED: "Le widget ne démarre pas",
    SECOND_KEY_REFUSED: "Le widget ne démarre pas",
    UNREACHABLE: "Le widget ne démarre pas",
    UNREADABLE: "KIRA ne peut plus lire la clé d'un projet",
    INVALID_SETTINGS: invalidSettings,
  },
};
export const problemText = (of: Channel, problem: ChannelProblem) => problems[of][problem];

// Under the state: what it is connected to, or what is wrong.
function detail(of: Channel, status: ChannelStatus, whenOff: string): string {
  switch (status.kind) {
    case "ON":
      return (
        (of === "SLACK" && status.label !== null ? `Espace « ${status.label} »` : status.label) ??
        (status.source !== "INSTALLATION"
          ? ""
          : of === "WIDGET"
            ? "Des sites sont réglés à l'installation"
            : "Réglé à l'installation")
      );
    case "OFF":
      return whenOff;
    case "PROBLEM":
      return problemText(of, status.problem);
    case "SILENT":
      return "Le serveur de KIRA ne répond pas";
    default:
      return "Moins d'une minute";
  }
}

const rows: { of: Channel; path: string; what: string; whenOff: string }[] = [
  {
    of: "SLACK",
    path: "slack",
    what: "Dans les canaux Slack où KIRA est invitée",
    whenOff: "KIRA n'est dans aucun espace Slack",
  },
  {
    of: "EMAIL",
    path: "email",
    what: "En écrivant à une adresse",
    whenOff: "KIRA ne reçoit aucun e-mail",
  },
  {
    of: "WIDGET",
    path: "widget",
    what: "Depuis une bulle d'aide sur votre site",
    whenOff: "Aucun site",
  },
];

const connectionRow = (
  name: string,
  what: string,
  state: Fragment,
  stateDetail: string,
  path: string,
  action: string,
  isMain: boolean,
): Fragment =>
  html`<tr>
    <td><strong>${name}</strong><span class="muted">${what}</span></td>
    <td>${state}<span class="muted">${stateDetail}</span></td>
    <td class="actions">
      <a class="button ${isMain ? "primary" : ""}" href="/admin/channels/${path}">${action}</a>
    </td>
  </tr>`;

const connectionTable = (title: string, first: string, body: Fragment | Fragment[]): Fragment =>
  html`<h2>${title}</h2>
    <div class="table connections">
      <table>
        <thead>
          <tr>
            <th>${first}</th>
            <th>État</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${body}
        </tbody>
      </table>
    </div>`;

export interface SendingState {
  mail: AccountMail | undefined;
  isUnreadable: boolean;
  failingSince: string | undefined;
}

function sendingRow({ mail, isUnreadable, failingSince }: SendingState): Fragment {
  const name = mail === undefined ? "Aucune boîte" : (mail.address ?? "Boîte de l'installation");
  const isOff = mail === undefined && !isUnreadable;
  const [state, stateDetail] = isUnreadable
    ? [
        badge("Ne répond plus", "red"),
        "KIRA ne peut plus lire le mot de passe de la boîte choisie ici",
      ]
    : mail === undefined
      ? [badge("Non branchée", "gray"), "Vous donnez vous-même les mots de passe"]
      : [
          failingSince === undefined ? badge("Branchée", "green") : badge("Ne répond plus", "red"),
          mail.source === "SITE" ? "Donnée ici" : "Donnée à l'installation",
        ];
  return connectionRow(
    name,
    "Envoie les invitations et les liens « Mot de passe oublié »",
    state,
    stateDetail,
    "sending",
    isOff ? "Brancher" : "Changer",
    isOff,
  );
}

export function channelsPage(
  view: ViewContext,
  statuses: Record<Channel, ChannelStatus>,
  sending: SendingState,
  links: ChannelLinkRow[],
  projects: ProjectRow[],
  feedback: Feedback = {},
): Fragment {
  const projectLabels = Object.fromEntries(projects.map((project) => [project.id, project.key]));
  const isChanging = Object.values(statuses).some(isPassing);
  return adminPage(
    view,
    "channels",
    "Canaux",
    feedback,
    // Looked at again by the script while something changes, so a form being filled in below stays.
    html`<div
        id="channel-states"
        aria-live="polite"
        ${isChanging ? html`data-refresh="${refreshSeconds}"` : ""}
      >
        ${connectionTable(
          "Par où vos clients écrivent à KIRA",
          "Canal",
          rows.map(({ of, path, what, whenOff }) => {
            const status = statuses[of];
            const isOff = status.kind === "OFF";
            return connectionRow(
              channelLabels[of],
              what,
              statusBadge(status),
              detail(of, status, whenOff),
              path,
              isOff ? "Brancher" : "Voir",
              isOff,
            );
          }),
        )}
      </div>
      ${connectionTable("E-mails envoyés à votre équipe", "Boîte", sendingRow(sending))}
      <h2>Quel canal pour quel projet</h2>
      <p class="muted">
        Un canal réservé à un projet évite à KIRA de deviner le projet : un canal Slack (son
        identifiant, par exemple C012AB3CD), une adresse e-mail transférée à KIRA, ou le widget d'un
        site (le code du projet).
      </p>
      <div class="table">
        <table>
          <thead>
            <tr>
              <th>Projet</th>
              <th>Canal</th>
              <th>Identifiant</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${links.map(
              (row) =>
                html`<tr>
                  <td>${row.projectKey}</td>
                  <td>${channelLabels[row.channel]}</td>
                  <td>${row.externalId}</td>
                  <td>${actionButton(`/admin/channels/${row.id}/remove`, "Retirer")}</td>
                </tr>`,
            )}
          </tbody>
        </table>
      </div>
      <section class="card">
        <h2>Réserver un canal à un projet</h2>
        <form method="post" action="/admin/channels">
          <label>
            Projet
            <select name="projectId" required>
              ${options(
                projects.map((project) => project.id),
                projectLabels,
                undefined,
              )}
            </select>
          </label>
          <label>
            Canal
            <select name="channel">
              ${options(channel.enumValues, channelLabels, undefined)}
            </select>
          </label>
          <label>Identifiant <input name="externalId" maxlength="254" required /></label>
          <button class="primary" type="submit">Réserver le canal</button>
        </form>
      </section>`,
  );
}

// On every page, for the administrators: nobody else would tell them that a channel stopped.
export function channelNotices(
  states: ToldState[],
  formatDate: ViewContext["formatDate"],
): Fragment[] {
  const silent = states.find(({ isSilent }) => isSilent);
  if (silent !== undefined) {
    return [
      html`<div class="warning" role="status">
        <strong
          >Le serveur de KIRA ne répond pas depuis le
          ${formatDate(silent.seenAt.toISOString())}.</strong
        ><br />
        Aucun canal ne reçoit de message. À faire : prévenir la personne qui gère le serveur.
      </div>`,
    ];
  }
  return states.flatMap(({ channel: of, state, problem, since }) =>
    state === "PROBLEM" && problem !== null
      ? [
          html`<div class="warning" role="status">
            <strong
              >${channelLabels[of]} : ${problemText(of, problem)} depuis le
              ${formatDate(since.toISOString())}.</strong
            ><br />
            À faire :
            <a href="/admin/channels/${of.toLowerCase()}">voir comment le réparer</a>.
          </div>`,
        ]
      : [],
  );
}

// What an administrator reads at the top of the page of a channel that does not work.
export function trouble(
  of: Channel,
  status: ChannelStatus,
  view: ViewContext,
  effect: string,
  todo: Record<ChannelProblem, string>,
): Fragment {
  if (status.kind === "SILENT") {
    const since =
      status.since === undefined ? "" : ` depuis le ${view.formatDate(status.since.toISOString())}`;
    return html`<p class="error alert" role="alert">
      <strong>Le serveur de KIRA ne répond pas${since}.</strong><br />
      Aucun canal ne reçoit de message en ce moment. À faire : prévenir la personne qui gère le
      serveur.
    </p>`;
  }
  if (status.kind !== "PROBLEM") {
    return html``;
  }
  return html`<p class="error alert" role="alert">
    <strong
      >${problemText(of, status.problem)} depuis le
      ${view.formatDate(status.since.toISOString())}.</strong
    ><br />
    ${effect}<br />
    À faire : ${todo[status.problem]}
  </p>`;
}
