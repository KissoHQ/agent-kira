import {
  type RequestRecord,
  requestPriority,
  requestStatus,
  requestType,
} from "@request-agent/core";
import { html } from "hono/html";

import { channelBadge, priorityBadge, statusBadge, typeBadge } from "./badges.ts";
import {
  channelLabels,
  eventLabels,
  formatConfidence,
  priorityLabels,
  reviewReasonLabel,
  statusLabels,
  typeLabels,
} from "./labels.ts";
import { type Fragment, options, page, type ViewContext } from "./layout.ts";

// Results of the actions, shown after the redirection that follows them.
export const notices = {
  reviewed: "Enregistré : la demande est à jour.",
  unread:
    "Enregistré. La demande a reçu du nouveau pendant que vous la consultiez (message ou action de l'agent) : lisez-la avant de continuer.",
  duplicate: "Demande marquée comme doublon : elle suit la demande d'origine.",
  notDuplicate: "Doublon écarté : la demande a de nouveau son propre statut.",
  moved: "Message déplacé dans cette demande.",
} as const;

export type Notice = keyof typeof notices;

const referencePattern = "[Rr][Ee][Qq]-[0-9]{1,9}";

const actorLabels = { AGENT: "Agent", HUMAN: "Personne de l'équipe", SYSTEM: "Système" } as const;

// Names of the details stored with events, in the words of the team.
const detailLabels: Record<string, string> = {
  title: "titre",
  status: "statut",
  type: "type",
  priority: "priorité",
  confidence: "confiance",
  threshold: "seuil de revue",
  reviewReasons: "raisons de revue",
  model: "modèle",
  promptVersion: "version des instructions",
  reason: "raison",
  changes: "changements",
  question: "question",
  duplicateOf: "doublon de",
  projectKey: "projet",
  trust: "expéditeur",
  limit: "limite atteinte",
  from: "depuis",
  to: "vers",
};
const percentDetails = new Set(["confidence", "threshold"]);
// The values that the database keeps as codes.
const valueLabels: Record<string, Record<string, string>> = {
  type: typeLabels,
  status: statusLabels,
  priority: priorityLabels,
  trust: { VERIFIED: "vérifié", UNVERIFIED: "non vérifié" },
  limit: { SENDER: "messages d'une même personne", SHARED: "messages d'inconnus" },
};

// Event details are stored as JSON: shown as "name : value", with "from → to" for changes.
function describeValue(value: unknown, key = ""): string {
  if (typeof value === "number" && percentDetails.has(key)) {
    return formatConfidence(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      key === "reviewReasons" && typeof item === "string"
        ? reviewReasonLabel(item)
        : describeValue(item),
    );
    return items.length === 0 ? "aucune" : items.join(", ");
  }
  if (value !== null && typeof value === "object" && "from" in value && "to" in value) {
    return `${describeValue(value.from, key)} → ${describeValue(value.to, key)}`;
  }
  if (value !== null && typeof value === "object") {
    const items = Object.entries(value).map(
      ([name, item]) => `${detailLabels[name] ?? name} : ${describeValue(item, name)}`,
    );
    return items.length === 0 ? "aucun" : items.join(", ");
  }
  if (typeof value === "string" && key === "reason") {
    return reviewReasonLabel(value);
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return valueLabels[key]?.[String(value)] ?? String(value);
  }
  return "—";
}

function describeEventData({ type, data }: RequestRecord["history"][number]): string {
  if (data === null || typeof data !== "object" || Object.keys(data).length === 0) {
    return "";
  }
  return describeValue(data, type === "STATUS_CHANGED" ? "status" : "");
}

const requestLink = (reference: string) =>
  html`<a class="reference" href="/requests/${reference}">${reference}</a>`;

function duplicateLink({ duplicateOf, duplicateConfirmed }: RequestRecord): Fragment | string {
  if (duplicateOf === null) {
    return "—";
  }
  const label = duplicateConfirmed ? "Doublon de" : "Doublon possible de";
  return html`${label} ${requestLink(duplicateOf)}`;
}

// The other requests about the same problem, with who made them.
function alsoReported(record: RequestRecord): Fragment {
  return html`<ul class="reports">
    ${record.duplicates.map(
      ({ reference, requester, confirmed }) =>
        html`<li>
          ${requestLink(reference)} · ${requester ?? "Expéditeur inconnu"}
          ${confirmed ? "" : html`<span class="muted">(à confirmer)</span>`}
        </li>`,
    )}
  </ul>`;
}

function details(view: ViewContext, record: RequestRecord): Fragment {
  const requester = record.requesterContact;
  return html`<dl>
    <dt>Type</dt>
    <dd>${typeBadge(record.type)}</dd>
    <dt>Statut</dt>
    <dd>${statusBadge(record.status)}</dd>
    <dt>Priorité</dt>
    <dd>${priorityBadge(record.priority)}</dd>
    <dt>Projet</dt>
    <dd>${record.projectKey === null ? "—" : `${record.projectKey} · ${record.projectName}`}</dd>
    <dt>Auteur</dt>
    <dd>
      ${
        requester === null
          ? "—"
          : [requester.name, requester.email, requester.organization]
              .filter((part) => part !== null)
              .join(" · ")
      }
    </dd>
    <dt>Source</dt>
    <dd>${channelBadge(record.sourceChannel)}</dd>
    <dt>Confiance de l'agent</dt>
    <dd>${formatConfidence(record.confidence)}</dd>
    <dt>Doublon</dt>
    <dd>${duplicateLink(record)}</dd>
    ${
      record.duplicates.length === 0
        ? ""
        : html`<dt>Signalé aussi dans</dt>
            <dd>${alsoReported(record)}</dd>`
    }
    <dt>Créée</dt>
    <dd>${view.formatDate(record.createdAt)}</dd>
    <dt>Mise à jour</dt>
    <dd>${view.formatDate(record.updatedAt)}</dd>
    <dt>Résumé</dt>
    <dd>${record.summary ?? "—"}</dd>
    <dt>Description</dt>
    <dd>${record.description ?? "—"}</dd>
  </dl>`;
}

// What the person chose in the form, kept when the action is refused so that they do not choose again.
export interface Choices {
  type?: string | undefined;
  priority?: string | undefined;
  projectKey?: string | undefined;
  status?: string | undefined;
  duplicateOf?: string | undefined;
}

// What the person sees of the request, sent back with each action.
const seenVersion = (record: RequestRecord) =>
  html`<input type="hidden" name="version" value="${record.version}" />`;

// A field is saved only when the person changed it: the value it had when they opened the page goes
// with it, so that what they left alone does not undo what changed meanwhile.
const shownValue = (field: string, value: string | null) =>
  html`<input type="hidden" name="shown.${field}" value="${value ?? ""}" />`;

function reviewForm(
  record: RequestRecord,
  projects: { key: string; name: string }[],
  choices: Choices,
): Fragment {
  const projectLabels = Object.fromEntries(
    projects.map((project) => [project.key, `${project.key} · ${project.name}`]),
  );
  return html`<form method="post" action="/requests/${record.reference}/review">
    ${seenVersion(record)}
    ${
      record.duplicateConfirmed
        ? ""
        : html`${shownValue("status", record.status)}
            <label>
              Statut
              <select name="status">
                ${options(requestStatus.enumValues, statusLabels, choices.status ?? record.status)}
              </select>
            </label>`
    }
    ${shownValue("type", record.type)}
    <label>
      Type
      <select name="type">
        ${options(requestType.enumValues, typeLabels, choices.type ?? record.type)}
      </select>
    </label>
    ${shownValue("priority", record.priority)}
    <label>
      Priorité
      <select name="priority">
        <option value="">${record.priority === null ? "Non définie" : "Inchangée"}</option>
        ${options(requestPriority.enumValues, priorityLabels, choices.priority ?? record.priority)}
      </select>
    </label>
    ${shownValue("projectKey", record.projectKey)}
    <label>
      Projet
      <select name="projectKey">
        <option value="">${record.projectKey === null ? "Aucun" : "Inchangé"}</option>
        ${options(
          projects.map((project) => project.key),
          projectLabels,
          choices.projectKey ?? record.projectKey,
        )}
      </select>
    </label>
    ${
      record.needsReview
        ? html`<p class="muted">Enregistrer retire aussi la demande de la liste « À revoir ».</p>`
        : ""
    }
    <button class="primary" type="submit">Enregistrer</button>
  </form>`;
}

const notDuplicateForm = (record: RequestRecord) =>
  html`<form method="post" action="/requests/${record.reference}/not-duplicate">
    ${seenVersion(record)}
    <button type="submit">Ce n'est pas un doublon</button>
  </form>`;

function duplicateCard(record: RequestRecord, choices: Choices): Fragment {
  const { reference, duplicateOf, duplicateConfirmed } = record;
  if (duplicateOf !== null && duplicateConfirmed) {
    return html`<section class="card">
      <h2>Doublon</h2>
      <p>
        Cette demande suit ${requestLink(duplicateOf)} : elle prend son statut. Changez le statut de
        ${duplicateOf} pour changer les deux.
      </p>
      ${notDuplicateForm(record)}
    </section>`;
  }
  const effect = html`<p class="muted">
    Elle suivra le statut de la demande d'origine. Son auteur garde sa propre référence et n'est pas
    informé de l'autre demande.
  </p>`;
  if (duplicateOf !== null) {
    return html`<section class="card">
      <h2>Doublon possible</h2>
      <p>Cette demande semble parler du même problème que ${requestLink(duplicateOf)}.</p>
      ${effect}
      <form method="post" action="/requests/${reference}/duplicate">
        ${seenVersion(record)}
        <input type="hidden" name="duplicateOf" value="${duplicateOf}" />
        <button type="submit">C'est un doublon</button>
      </form>
      ${notDuplicateForm(record)}
    </section>`;
  }
  return html`<section class="card">
    <h2>Marquer comme doublon</h2>
    ${effect}
    <form method="post" action="/requests/${reference}/duplicate">
      ${seenVersion(record)}
      <label>
        Demande d'origine
        <input
          name="duplicateOf"
          value="${choices.duplicateOf ?? ""}"
          placeholder="REQ-0042"
          pattern="${referencePattern}"
          required
        />
      </label>
      <button type="submit">Marquer comme doublon</button>
    </form>
  </section>`;
}

// Each action is a card of its own, in the side column of the page.
function actions(
  record: RequestRecord,
  projects: { key: string; name: string }[],
  choices: Choices,
): Fragment {
  // The question to answer comes first.
  const isAsked = record.duplicateOf !== null && !record.duplicateConfirmed;
  return html`${isAsked ? duplicateCard(record, choices) : ""}
    <section class="card">
      <h2>Traiter la demande</h2>
      ${
        record.needsReview
          ? html`<p class="review">
              À revoir :
              ${record.reviewReasons.map(reviewReasonLabel).join(", ") || "raison inconnue"}
            </p>`
          : ""
      }
      ${reviewForm(record, projects, choices)}
    </section>
    ${isAsked ? "" : duplicateCard(record, choices)}`;
}

// For a message filed in the wrong request. A request always keeps one message at least.
function moveForm(record: RequestRecord, messageId: string): Fragment {
  return html`<details>
    <summary>Déplacer ce message</summary>
    <form method="post" action="/requests/${record.reference}/messages/${messageId}/move">
      ${seenVersion(record)}
      <label>
        Vers une autre demande de la même personne (vide : une nouvelle demande)
        <input name="to" placeholder="REQ-0042" pattern="${referencePattern}" />
      </label>
      ${
        record.requesterContact === null
          ? html`<p class="muted">
              Cette personne n'est pas dans les contacts : n'importe qui a pu écrire sous son
              adresse. Vérifiez que les deux demandes viennent bien d'elle.
            </p>`
          : ""
      }
      <button type="submit">Déplacer</button>
    </form>
  </details>`;
}

function messageList(view: ViewContext, record: RequestRecord): Fragment {
  if (record.messages.length === 0) {
    return html`<p class="muted">Aucun message.</p>`;
  }
  const received = record.messages.filter((message) => message.direction === "INBOUND");
  const hasSeveral = received.length > 1 || record.pageCount > 1;
  return html`${record.messages.map(
    (message) =>
      html`<article class="message ${message.direction === "OUTBOUND" ? "outbound" : ""}">
        <div class="muted">
          ${message.direction === "OUTBOUND" ? "Réponse de l'agent" : "Reçu"} ·
          ${channelLabels[message.channel]} · ${message.authorName ?? message.sender} ·
          ${view.formatDate(message.sentAt)}
        </div>
        ${message.subject === null ? "" : html`<strong>${message.subject}</strong>`}
        <pre>${message.bodyText}</pre>
        ${
          message.isCut
            ? html`<p class="muted">
                E-mail trop volumineux : seul son début a été lu. Des fichiers joints peuvent
                manquer ou être incomplets. L'original est dans la boîte e-mail de l'agent.
              </p>`
            : ""
        }
        ${
          message.attachments.length === 0
            ? ""
            : html`<div class="muted">Pièces jointes :</div>
                <ul class="muted attachments">
                  ${message.attachments.map(
                    (file) =>
                      html`<li>
                        ${
                          file.stored
                            ? html`<a href="/attachments/${file.id}">${file.filename}</a>`
                            : file.filename
                        }
                        (${file.contentType}, ${Math.ceil(file.sizeBytes / 1024)}
                        Ko${file.stored ? "" : ", contenu non gardé"})
                      </li>`,
                  )}
                </ul>`
        }
        ${hasSeveral && message.direction === "INBOUND" ? moveForm(record, message.id) : ""}
      </article>`,
  )}`;
}

function history(view: ViewContext, record: RequestRecord): Fragment {
  return html`<ol class="history">
    ${record.history.map(
      (event) =>
        html`<li>
          <strong>${eventLabels[event.type]}</strong> · ${view.formatDate(event.at)} ·
          ${
            event.actorType === "HUMAN"
              ? (event.actorName ?? actorLabels.HUMAN)
              : actorLabels[event.actorType]
          }
          ${event.channel === null ? "" : ` · ${channelLabels[event.channel]}`}
          ${
            describeEventData(event) === ""
              ? ""
              : html`<div class="muted">${describeEventData(event)}</div>`
          }
        </li>`,
    )}
  </ol>`;
}

// The rest of the messages and of the history, when there are too many for one page.
function otherPages({ reference, page: shown, pageCount }: RequestRecord): Fragment {
  if (pageCount === 1) {
    return html``;
  }
  const link = (target: number, label: string) =>
    html`<a href="/requests/${reference}?page=${target}">${label}</a>`;
  return html`<nav class="pages" aria-label="Pages">
    ${shown > 1 ? link(shown - 1, "Plus récents") : ""}
    <span class="muted">Page ${shown} sur ${pageCount} des messages et de l'historique</span>
    ${shown < pageCount ? link(shown + 1, "Plus anciens") : ""}
  </nav>`;
}

export function requestPage(
  view: ViewContext,
  record: RequestRecord,
  projects: { key: string; name: string }[],
  feedback: { notice?: Notice; error?: string; choices?: Choices },
): Fragment {
  return page(
    record.reference,
    html`<p><a href="/">← Toutes les demandes</a></p>
      <h1>
        ${record.reference} · ${record.title}
        ${record.needsReview ? html` <span class="review">À revoir</span>` : ""}
      </h1>
      ${
        feedback.notice === undefined
          ? ""
          : html`<p class="notice" role="status">${notices[feedback.notice]}</p>`
      }
      ${
        feedback.error === undefined
          ? ""
          : html`<p class="error" role="alert">${feedback.error}</p>`
      }
      <div class="detail">
        <div class="detail-main">
          <h2>Messages</h2>
          ${messageList(view, record)}
          <h2>Historique</h2>
          ${history(view, record)} ${otherPages(record)}
        </div>
        <aside class="detail-side">
          <section class="card">${details(view, record)}</section>
          ${actions(record, projects, feedback.choices ?? {})}
        </aside>
      </div>`,
    view,
  );
}
