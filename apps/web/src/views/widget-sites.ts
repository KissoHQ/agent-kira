import type { ChannelProblem, ProjectRow, WidgetSiteRow } from "@request-agent/core";
import { html } from "hono/html";

import type { ChannelStatus } from "../channel-status.ts";
import { actionButton, adminPage, confirmField, type Feedback } from "./admin.ts";
import { badge } from "./badges.ts";
import {
  backToChannels,
  missingSetting,
  noSecret,
  statusBadge,
  tellServer,
  trouble,
} from "./channels.ts";
import { type Fragment, options, type ViewContext } from "./layout.ts";

const todo: Record<ChannelProblem, string> = {
  KEY_REFUSED: tellServer,
  SECOND_KEY_REFUSED: tellServer,
  UNREACHABLE: tellServer,
  INVALID_SETTINGS: tellServer,
  UNREADABLE:
    "créer une nouvelle clé pour chaque projet où les clients étaient reconnus, et la donner à votre développeur.",
};

const widgetCode = (origin: string, projectKey: string, attributes = "") =>
  `<script src="${origin}/widget/widget.js" data-project="${projectKey}"${attributes} defer></script>`;

// Copied by the script of the interface, and selected by hand without it.
const copied = (id: string, text: string, label: string): Fragment =>
  html`<pre class="code" id="${id}">${text}</pre>
    <button class="primary" type="button" data-copy="${id}">${label}</button>`;

// For the developer of the site. The signature is the one the widget checks: see docs/widget.md.
const developerNotice = (origin: string, projectKey: string, key: string) =>
  `Reconnaître vos clients dans la bulle d'aide KIRA (projet ${projectKey})

1. Gardez cette clé dans les réglages secrets du serveur de votre site, sous le nom KIRA_WIDGET_KEY.
   Ne la mettez jamais dans une page ni dans le code envoyé au navigateur.

${key}

2. À chaque page affichée à une personne connectée, votre serveur calcule trois valeurs (exemple en Node.js) :

import { createHmac } from "node:crypto";

const email = user.email.trim().toLowerCase();
const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
const signature = createHmac("sha256", process.env.KIRA_WIDGET_KEY)
  .update(\`\${email}\\n${projectKey}\\n\${expires}\`)
  .digest("hex");

   N'envoyez que des adresses e-mail que votre site a vérifiées, par exemple avec un lien de
   confirmation : KIRA montre ses demandes à la personne qui a cette adresse.

3. Il les écrit dans le code de la bulle d'aide, à la place de EMAIL, EXPIRES et SIGNATURE :

${widgetCode(
  origin,
  projectKey,
  ' data-user-email="EMAIL" data-user-expires="EXPIRES" data-user-signature="SIGNATURE"',
)}

Pour une personne qui n'est pas connectée, laissez le code sans les attributs data-user-.`;

export interface WidgetPage {
  status: ChannelStatus;
  sites: WidgetSiteRow[];
  // The site whose code is shown.
  shown: WidgetSiteRow | undefined;
  projects: ProjectRow[];
  // Where the browsers load the widget from.
  origin: string | undefined;
  canSave: boolean;
  // The key just created, shown this once.
  newKey?: string;
  // What was typed, shown again after a refusal.
  typed?: { origin?: string; projectId?: string };
}

const codeCard = (site: WidgetSiteRow, origin: string | undefined): Fragment =>
  html`<section class="card">
    <h2>1. Le code à poser sur ${site.origin}</h2>
    ${
      origin === undefined
        ? missingSetting(
            "WIDGET_PUBLIC_ORIGIN",
            "KIRA ne connaît pas l'adresse publique du widget et ne peut pas écrire le code",
          )
        : html`<p class="muted">
              Envoyez-le à la personne qui s'occupe du site. Elle le colle dans les pages où la
              bulle d'aide doit apparaître.
            </p>
            ${copied("widget-code", widgetCode(origin, site.projectKey), "Copier le code")}`
    }
  </section>`;

function keyCard(site: WidgetSiteRow, page: WidgetPage): Fragment {
  const { origin, newKey, canSave } = page;
  if (newKey !== undefined) {
    return html`<section class="card">
      <h2>2. Reconnaître vos clients : la clé est créée</h2>
      <p class="warning">
        <strong>Copiez cette notice maintenant : la clé ne sera plus jamais affichée.</strong>
        Donnez-la à votre développeur par un moyen sûr : qui a la clé peut écrire à KIRA au nom de
        vos clients.
      </p>
      ${copied(
        "widget-notice",
        developerNotice(origin ?? "https://ADRESSE-DU-WIDGET", site.projectKey, newKey),
        "Copier la clé et la notice",
      )}
    </section>`;
  }
  return html`<section class="card">
    <h2>2. Reconnaître vos clients (conseillé)</h2>
    <p class="muted">
      Sans cette étape, KIRA ne sait pas qui écrit : chaque demande attend votre équipe. Si vos
      clients se connectent à votre site, votre développeur peut transmettre leur identité à KIRA
      avec une clé secrète. Un projet n'a qu'une clé : une nouvelle remplace celle qui a pu être
      donnée à l'installation.
    </p>
    <p class="muted">
      KIRA ajoute elle-même ces clients dans <a href="/admin/contacts">Contacts</a> à leur première
      demande. Un contact enregistré par votre équipe n'est reconnu sur ce site que s'il a le projet
      ${site.projectKey}.
    </p>
    ${
      site.hasKey
        ? html`<p class="warning">
            Le projet ${site.projectKey} a déjà une clé. En créer une autre annule l'ancienne : vos
            clients ne sont plus reconnus tant que votre développeur n'a pas posé la nouvelle.
          </p>`
        : ""
    }
    ${
      canSave
        ? html`<form method="post" action="/admin/channels/widget/key">
            <input type="hidden" name="site" value="${site.id}" />
            ${confirmField}
            <button type="submit">
              ${site.hasKey ? "Remplacer la clé" : "Créer la clé et la notice pour le développeur"}
            </button>
          </form>`
        : noSecret
    }
  </section>`;
}

const sitesTable = (sites: WidgetSiteRow[]): Fragment =>
  html`<h2>Sites où le widget est autorisé</h2>
    <div class="table connections">
      <table>
        <thead>
          <tr>
            <th>Site</th>
            <th>Projet</th>
            <th>Clients reconnus</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${sites.map(
            (site) =>
              html`<tr>
                <td>${site.origin}</td>
                <td>${site.projectKey}</td>
                <td>
                  ${site.hasKey ? badge("Clé créée", "green") : badge("Pas encore", "yellow")}
                </td>
                <td class="actions">
                  <a class="button" href="/admin/channels/widget?site=${site.id}">Voir le code</a>
                  ${actionButton(`/admin/channels/widget/sites/${site.id}/remove`, "Retirer")}
                </td>
              </tr>`,
          )}
        </tbody>
      </table>
    </div>
    <p class="muted">Retirer le dernier site d'un projet annule aussi sa clé.</p>`;

export function widgetPage(view: ViewContext, page: WidgetPage, feedback: Feedback = {}): Fragment {
  const { status, sites, shown, projects, typed } = page;
  const open = projects.filter((project) => !project.archived);
  return adminPage(
    view,
    "channels",
    "Widget",
    feedback,
    html`${backToChannels}
      ${trouble("WIDGET", status, view, "La bulle d'aide ne marche pas comme prévu.", todo)}
      <p>Bulle d'aide sur vos sites : ${statusBadge(status)}</p>
      ${
        status.source === "INSTALLATION" && status.kind !== "OFF"
          ? html`<p class="muted">
              Des sites ont été réglés à l'installation : ils continuent de marcher et ne sont pas
              dans cette liste.
            </p>`
          : ""
      }
      ${shown === undefined ? "" : html`${codeCard(shown, page.origin)} ${keyCard(shown, page)}`}
      ${sites.length === 0 ? "" : sitesTable(sites)}
      <section class="card">
        <h2>Ajouter un site</h2>
        ${
          open.length === 0
            ? html`<p>
                Créez d'abord le projet du site, dans <a href="/admin/projects">Projets</a>.
              </p>`
            : html`<form method="post" action="/admin/channels/widget/sites">
                <label>
                  Projet
                  <select name="projectId" required>
                    ${options(
                      open.map((project) => project.id),
                      Object.fromEntries(open.map((project) => [project.id, project.key])),
                      typed?.projectId,
                    )}
                  </select>
                </label>
                <label>
                  Adresse du site
                  <input
                    name="origin"
                    value="${typed?.origin ?? ""}"
                    placeholder="https://portail.exemple.fr"
                    maxlength="500"
                    required
                  />
                </label>
                ${confirmField}
                <button class="primary" type="submit">Ajouter le site</button>
              </form>`
        }
      </section>`,
  );
}
