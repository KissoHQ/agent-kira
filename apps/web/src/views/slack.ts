import type { ChannelProblem } from "@request-agent/core";
import { html } from "hono/html";

import type { ChannelStatus } from "../channel-status.ts";
import { adminPage, confirmField, type Feedback } from "./admin.ts";
import {
  backToChannels,
  keyField,
  noSecret,
  outsideLink,
  statusBadge,
  tellServer,
  trouble,
  unplugCard,
} from "./channels.ts";
import type { Fragment, ViewContext } from "./layout.ts";

const newKeys = "recopier les deux clés depuis Slack, puis les coller ci-dessous.";
const todo: Record<ChannelProblem, string> = {
  KEY_REFUSED: newKeys,
  SECOND_KEY_REFUSED: newKeys,
  UNREADABLE: newKeys,
  INVALID_SETTINGS: tellServer,
  UNREACHABLE:
    "rien pour l'instant, KIRA réessaie toute seule. Si cela dure, prévenir la personne qui gère le serveur.",
};

const steps = (appLink: string): Fragment =>
  html`<ol class="steps">
    <li>
      <strong>Créez l'application KIRA dans votre Slack.</strong>
      <span class="muted"
        >Le bouton ouvre le site de Slack, déjà rempli. Choisissez votre espace, puis cliquez sur «
        Next » et « Create ». Si elle existe déjà, ouvrez-la et passez à l'étape 2.</span
      >
      ${outsideLink(appLink, "Ouvrir Slack", true)}
    </li>
    <li>
      <strong>Installez-la et copiez la première clé.</strong>
      <span class="muted"
        >Sur le site de Slack, menu « OAuth &amp; Permissions » : cliquez sur « Install », acceptez,
        puis copiez la clé « Bot User OAuth Token ». Elle commence par <kbd>xoxb-</kbd></span
      >
    </li>
    <li>
      <strong>Créez et copiez la deuxième clé.</strong>
      <span class="muted"
        >Menu « Basic Information », partie « App-Level Tokens » : cliquez sur « Generate Token and
        Scopes », donnez un nom, ajoutez <kbd>connections:write</kbd>, validez, puis copiez la clé.
        Elle commence par <kbd>xapp-</kbd></span
      >
    </li>
    <li><strong>Collez les deux clés ici.</strong></li>
  </ol>`;

export interface SlackPage {
  status: ChannelStatus;
  appLink: string;
  canSave: boolean;
}

export function slackPage(
  view: ViewContext,
  { status, appLink, canSave }: SlackPage,
  feedback: Feedback = {},
): Fragment {
  const isOff = status.kind === "OFF";
  return adminPage(
    view,
    "channels",
    "Slack",
    feedback,
    html`${backToChannels}
      ${trouble("SLACK", status, view, "KIRA ne répond plus dans Slack.", todo)}
      ${
        isOff
          ? ""
          : html`<section class="card">
              <h2>Slack ${statusBadge(status)}</h2>
              <dl>
                <dt>Espace</dt>
                <dd>${status.label ?? "—"}</dd>
                <dt>Clés</dt>
                <dd>
                  ${
                    status.source === "INSTALLATION"
                      ? "Données à l'installation"
                      : "Enregistrées, jamais réaffichées"
                  }
                </dd>
              </dl>
            </section>`
      }
      <section class="card">
        <h2>${isOff ? "Brancher Slack" : "Changer les clés ou l'espace"}</h2>
        ${steps(appLink)}
        ${
          canSave
            ? html`<form method="post" action="/admin/channels/slack">
                ${keyField("botToken", "Première clé", "xoxb-…")}
                ${keyField("appToken", "Deuxième clé", "xapp-…")} ${confirmField}
                <button class="primary" type="submit">
                  ${isOff ? "Tester et brancher" : "Tester et remplacer"}
                </button>
              </form>`
            : noSecret
        }
        <p class="muted">
          Ensuite, dans chaque canal Slack où KIRA doit répondre, écrivez
          <kbd>/invite @KIRA</kbd>
        </p>
        <p class="muted">
          Si Slack demande une autorisation, elle est donnée par la personne qui gère votre Slack.
        </p>
      </section>
      ${
        isOff || !canSave
          ? ""
          : unplugCard(
              "/admin/channels/slack/unplug",
              "Slack",
              "KIRA ne répondra plus dans Slack et les clés enregistrées seront effacées.",
            )
      }`,
  );
}
