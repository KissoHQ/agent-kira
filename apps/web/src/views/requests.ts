import {
  channel,
  closedAtOnce,
  type ConsoleRequest,
  consolePageSize,
  type GatheredCounts,
  type listRequestsInput,
  type MessageLimit,
  type ReviewQueuePage,
  requestStatus,
  reviewPageSize,
  requestType,
} from "@request-agent/core";
import { html } from "hono/html";
import type { z } from "zod";

import { channelBadge, priorityBadge, statusBadge, typeBadge } from "./badges.ts";
import {
  channelLabels,
  formatConfidence,
  reviewReasonLabel,
  statusLabels,
  typeLabels,
} from "./labels.ts";
import { type Fragment, options, page, type ViewContext } from "./layout.ts";

type Filters = z.output<typeof listRequestsInput>;

function requestRows(view: ViewContext, items: ConsoleRequest[]): Fragment {
  if (items.length === 0) {
    return html`<p class="muted">Aucune demande.</p>`;
  }
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Référence</th>
          <th>Titre</th>
          <th>Type</th>
          <th>Projet</th>
          <th>Auteur</th>
          <th>Statut</th>
          <th>Priorité</th>
          <th>Source</th>
          <th>Confiance</th>
          <th>Mise à jour</th>
        </tr>
      </thead>
      <tbody>
        ${items.map(
          (item) =>
            html`<tr>
              <td><a href="/requests/${item.reference}">${item.reference}</a></td>
              <td>
                ${item.title} ${item.needsReview ? html` <span class="review">À revoir</span>` : ""}
                ${
                  item.reporters > 1
                    ? html`<div class="muted">Signalé par ${item.reporters} personnes</div>`
                    : ""
                }
              </td>
              <td>${typeBadge(item.type)}</td>
              <td>${item.projectKey ?? "—"}</td>
              <td>${item.requester ?? "—"}</td>
              <td>${statusBadge(item.status)}</td>
              <td>${priorityBadge(item.priority)}</td>
              <td>${channelBadge(item.sourceChannel)}</td>
              <td>${formatConfidence(item.confidence)}</td>
              <td>${view.formatDate(item.activeAt)}</td>
            </tr>`,
        )}
      </tbody>
    </table>
  </div>`;
}

// Link to another page of the same list, keeping the filters.
function pageLink(filters: Filters, pageNumber: number): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...filters, page: pageNumber })) {
    if (value !== undefined) {
      query.set(key, String(value));
    }
  }
  return `/?${query.toString()}`;
}

export function requestListPage(
  view: ViewContext,
  filters: Filters,
  result: { items: ConsoleRequest[]; total: number },
  projects: { key: string; name: string }[],
): Fragment {
  const pageCount = Math.max(1, Math.ceil(result.total / consolePageSize));
  const projectLabels = Object.fromEntries(projects.map((project) => [project.key, project.key]));
  return page(
    "Demandes",
    html`<h1>Demandes</h1>
      <form class="filters" method="get" action="/">
        <label>
          Recherche
          <input
            type="search"
            name="query"
            value="${filters.query ?? ""}"
            placeholder="Titre, auteur, REQ-0042…"
            autocomplete="off"
          />
        </label>
        <label>
          Projet
          <select name="projectKey">
            <option value="">Tous</option>
            ${options(
              projects.map((project) => project.key),
              projectLabels,
              filters.projectKey?.toUpperCase(),
            )}
          </select>
        </label>
        <label>
          Statut
          <select name="status">
            <option value="">Tous</option>
            ${options(requestStatus.enumValues, statusLabels, filters.status)}
          </select>
        </label>
        <label>
          Type
          <select name="type">
            <option value="">Tous</option>
            ${options(requestType.enumValues, typeLabels, filters.type)}
          </select>
        </label>
        <label>
          Source
          <select name="channel">
            <option value="">Toutes</option>
            ${options(channel.enumValues, channelLabels, filters.channel)}
          </select>
        </label>
        <label>
          Revue
          <select name="needsReview">
            <option value="">Toutes</option>
            <option value="true" ${filters.needsReview === true ? "selected" : ""}>À revoir</option>
          </select>
        </label>
        <button class="primary" type="submit">Filtrer</button>
        <a href="/">Effacer</a>
      </form>
      <div id="results">
        <p class="muted" role="status">${result.total} demande${result.total > 1 ? "s" : ""}</p>
        ${requestRows(view, result.items)}
        ${
          pageCount > 1
            ? html`<nav class="pages">
                ${
                  filters.page > 1
                    ? html`<a href="${pageLink(filters, filters.page - 1)}">Page précédente</a>`
                    : ""
                }
                <span>Page ${filters.page} sur ${pageCount}</span>
                ${
                  filters.page < pageCount
                    ? html`<a href="${pageLink(filters, filters.page + 1)}">Page suivante</a>`
                    : ""
                }
              </nav>`
            : ""
        }
      </div>`,
    view.staff,
    "requests",
  );
}

// What messages sent in too large a number left in the queue, and when the person saw it.
export interface Gathered {
  counts: GatheredCounts;
  seenAt: string;
}

const plural = (value: number, one: string, many: string) => `${value} ${value > 1 ? many : one}`;

function closeForm(count: number, limit: MessageLimit, seenAt: string): Fragment {
  const label =
    count > closedAtOnce
      ? `Fermer les ${closedAtOnce} premières`
      : `Fermer ${plural(count, "demande", "demandes")}`;
  return html`<form method="post" action="/review/close-gathered">
    <input type="hidden" name="seenAt" value="${seenAt}" />
    <input type="hidden" name="limit" value="${limit}" />
    <button type="submit">${label}</button>
  </form>`;
}

function gatheredCard({ counts, seenAt }: Gathered): Fragment | string {
  if (counts.SENDER + counts.SHARED === 0) {
    return "";
  }
  return html`<section class="card">
    <h2>Messages envoyés en trop grand nombre</h2>
    <p>L'agent n'a pas lu ces demandes. Elles sont à la fin de la liste.</p>
    ${
      counts.SENDER === 0
        ? ""
        : html`<p>
              ${plural(counts.SENDER, "demande vient", "demandes viennent")} de personnes dont
              l'adresse est prouvée et qui ont écrit trop de messages. Si c'est une attaque, fermez
              tout d'un coup.
            </p>
            ${closeForm(counts.SENDER, "SENDER", seenAt)}`
    }
    ${
      counts.SHARED === 0
        ? ""
        : html`<p>
              ${plural(counts.SHARED, "demande vient", "demandes viennent")} d'une adresse que rien
              ne prouve, ou d'un moment où la limite commune à plusieurs inconnus était atteinte.
              <strong>Un vrai client peut être parmi elles</strong> : parcourez la liste avant de
              fermer.
            </p>
            ${closeForm(counts.SHARED, "SHARED", seenAt)}`
    }
  </section>`;
}

export function reviewQueuePage(
  view: ViewContext,
  queuePage: ReviewQueuePage,
  gathered: Gathered,
  closed: number | undefined,
): Fragment {
  const queue = queuePage.items;
  const pages = Math.max(Math.ceil(queuePage.total / reviewPageSize), 1);
  return page(
    "À revoir",
    html`<h1>À revoir</h1>
      ${
        closed === undefined
          ? ""
          : html`<p class="notice" role="status">
              ${plural(closed, "demande fermée", "demandes fermées")}.
            </p>`
      }
      <p class="muted">
        ${queuePage.total} demande${queuePage.total > 1 ? "s" : ""} dont l'agent n'est pas sûr, les
        plus anciennes d'abord. Ouvrez-en une pour la valider ou la corriger.
      </p>
      ${
        queue.length === 0
          ? html`<p>Aucune demande à revoir.</p>`
          : html`<div class="table">
              <table>
                <thead>
                  <tr>
                    <th>Référence</th>
                    <th>Titre</th>
                    <th>Raisons</th>
                    <th>Type</th>
                    <th>Projet</th>
                    <th>Créée</th>
                  </tr>
                </thead>
                <tbody>
                  ${queue.map(
                    ({ request, reasons }) =>
                      html`<tr>
                        <td><a href="/requests/${request.reference}">${request.reference}</a></td>
                        <td>${request.title}</td>
                        <td>${reasons.map(reviewReasonLabel).join(", ") || "—"}</td>
                        <td>${typeBadge(request.type)}</td>
                        <td>${request.projectKey ?? "—"}</td>
                        <td>${view.formatDate(request.createdAt)}</td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>`
      }
      ${
        pages > 1
          ? html`<nav class="pages" aria-label="Pages">
              ${queuePage.page > 1 ? html`<a href="/review?page=${queuePage.page - 1}">Précédente</a>` : ""}
              <span class="muted">Page ${queuePage.page} sur ${pages}</span>
              ${queuePage.page < pages ? html`<a href="/review?page=${queuePage.page + 1}">Suivante</a>` : ""}
            </nav>`
          : ""
      }
      ${gatheredCard(gathered)}`,
    view.staff,
    "review",
  );
}
