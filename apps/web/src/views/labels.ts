import type {
  channel,
  eventType,
  requestPriority,
  requestStatus,
  requestType,
} from "@request-agent/core";

// The team reads French, like the answers of the agent.

type Labels<T extends { enumValues: [string, ...string[]] }> = Record<
  T["enumValues"][number],
  string
>;

export const typeLabels: Labels<typeof requestType> = {
  BUG: "Bug",
  FEATURE_REQUEST: "Nouvelle fonctionnalité",
  CHANGE_REQUEST: "Demande de modification",
  EVOLUTION: "Évolution",
  SUPPORT: "Support",
  FOLLOW_UP: "Suivi",
  STATUS_REQUEST: "Demande de statut",
  OTHER: "Autre",
};

export const statusLabels: Labels<typeof requestStatus> = {
  NEW: "Nouvelle",
  IN_PROGRESS: "En cours",
  WAITING_FOR_INFO: "En attente d'informations",
  RESOLVED: "Résolue",
  CLOSED: "Fermée",
};

export const priorityLabels: Labels<typeof requestPriority> = {
  LOW: "Basse",
  MEDIUM: "Moyenne",
  HIGH: "Haute",
  CRITICAL: "Critique",
};

export const channelLabels: Labels<typeof channel> = {
  SLACK: "Slack",
  EMAIL: "E-mail",
  WIDGET: "Widget",
};

export const eventLabels: Labels<typeof eventType> = {
  CREATED: "Créée",
  CLASSIFIED: "Classée",
  UPDATED: "Modifiée",
  STATUS_CHANGED: "Statut changé",
  MESSAGE_ADDED: "Message ajouté",
  CLARIFICATION_REQUESTED: "Précision demandée",
  REVIEW_REQUESTED: "Revue demandée",
  REVIEWED: "Revue faite",
  MARKED_DUPLICATE: "Marquée comme doublon",
  DUPLICATE_REJECTED: "Doublon écarté",
  MESSAGE_MOVED: "Message déplacé",
};

const reviewReasonLabels: Record<string, string> = {
  LOW_CONFIDENCE: "Message pas assez clair pour l'agent",
  PROJECT_AMBIGUOUS: "Plusieurs projets possibles",
  PROJECT_UNKNOWN: "Projet inconnu",
  UNVERIFIED_SENDER: "Expéditeur non vérifié",
  POSSIBLE_DUPLICATE: "Doublon possible",
  // Why the agent added a message to a request that already exists.
  DUPLICATE: "Même problème, écrit par la même personne",
  FOLLOW_UP: "Suite de cette demande",
  UNHANDLED: "Message non traité par l'agent",
  TOO_MANY_MESSAGES: "Trop de messages reçus : celui-ci n'est pas passé par l'agent",
  UNREADABLE: "Message illisible, à ouvrir là où il est arrivé",
  UNPLUGGED: "Canal débranché avant la réponse de KIRA : personne n'a répondu",
  QUESTION_FOR_TEAM: "Question transmise à l'équipe",
  QUESTION_TO_SENDER: "Précision demandée à l'auteur",
  CLARIFICATION_LIMIT: "Toujours pas assez précise après les questions de l'agent",
  CHANGED_BY_AGENT: "Modifiée par l'agent, à la demande de l'auteur",
  REPLY_AFTER_CLOSING: "Nouveau message alors que la demande était terminée",
  MOVED_MESSAGE: "Créée à partir d'un message déplacé",
};

// Reasons are stored as text in the history, so an unknown one is shown as it is.
export const reviewReasonLabel = (reason: string) => reviewReasonLabels[reason] ?? reason;

export function dateFormatter(timeZone: string): (iso: string) => string {
  const format = new Intl.DateTimeFormat("fr-FR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone,
  });
  return (iso) => format.format(new Date(iso));
}

const percentage = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 1 });

// Rounded down: 99.8 % shown as 100 % would look surer than the threshold that sent it to review.
export const formatConfidence = (confidence: number | null) =>
  confidence === null
    ? "—"
    : `${percentage.format(Math.floor(confidence * 1000 + Number.EPSILON * 1000) / 10)} %`;
