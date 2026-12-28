import type { Context } from "hono";
import { z } from "zod";

import type { WebEnv as AdminEnv } from "./app.ts";
import type { Feedback } from "./views/admin.ts";

// What the pages of the administration share: their forms, and what they tell after an action.

export type Status = 200 | 400 | 403 | 404 | 409 | 429 | 503;

const notices = {
  saved: "Modification enregistrée.",
  archived: "Archivage mis à jour.",
  disabled: "État du compte mis à jour.",
  added: "Ajout enregistré.",
  invited: "Invitation envoyée par e-mail. Elle est valable 24 heures.",
  withdrawn: "Invitation annulée.",
  removed: "Canal retiré.",
  slack: "Slack a accepté les deux clés. KIRA se connecte : cela prend moins d'une minute.",
  email: "La boîte a accepté le mot de passe. KIRA se connecte : cela prend moins d'une minute.",
  unplugged: "Canal débranché. Les clés enregistrées sont effacées.",
  sending: "Boîte changée : les invitations et les liens partent maintenant de cette adresse.",
  forgotten: "Boîte retirée. Son mot de passe est effacé.",
  site: "Site ajouté. Il reste à poser le code ci-dessous.",
  siteRemoved:
    "Site retiré. S'il est aussi ajouté pour un autre projet, ou réglé à l'installation, la bulle d'aide y répond encore.",
  lastSiteRemoved:
    "Site retiré. C'était le dernier de ce projet : sa clé est annulée, plus personne ne peut écrire au nom de vos clients.",
  deleted: "Fichier supprimé.",
  password: "Mot de passe changé.",
} as const;
export type Notice = keyof typeof notices;
const isNotice = (value: string): value is Notice => Object.hasOwn(notices, value);

const errors = {
  DOMAIN_TAKEN: "Ce domaine est déjà celui d'un autre client.",
  KEY_TAKEN: "Ce code est déjà celui d'un autre projet.",
  KEY_LOCKED: "Le code d'un projet ne change pas : le widget et les canaux le désignent.",
  UNKNOWN_ORGANIZATION: "Ce client n'existe plus.",
  STAFF_ACCOUNT: "Ce contact est un compte de l'équipe : modifiez-le depuis la page Équipe.",
  CLIENT_CONTACT:
    "Cet e-mail est celui d'un contact d'un client : un compte de l'équipe ne peut pas le reprendre.",
  IDENTITY_TAKEN: "Cet e-mail ou cet identifiant Slack est déjà celui d'un autre contact.",
  UNKNOWN_PROJECT: "Un des projets n'existe plus.",
  ALREADY_LINKED: "Ce canal mène déjà à un projet.",
  SITE_TAKEN: "Ce site est déjà ajouté pour ce projet.",
  INVALID_SITE:
    "Cette adresse ne convient pas : copiez celle du site, qui commence par https://, depuis votre navigateur.",
  INVALID_SLACK:
    "Ces clés ne conviennent pas : la première commence par xoxb-, la deuxième par xapp-.",
  INVALID_MAILBOX: "Vérifiez l'adresse, le mot de passe et, s'il est demandé, le nom des serveurs.",
  NO_SECRET: "Rien n'est changé : le réglage SETTINGS_SECRET manque sur le serveur.",
  CHANGED_MEANWHILE:
    "Rien n'est enregistré : une autre personne a changé cette boîte au même moment. Regardez son état avant de recommencer.",
  LAST_ADMIN: "Il doit rester au moins un administrateur actif.",
  NOT_FOUND: "Élément introuvable.",
  WRONG_PASSWORD: "Mot de passe actuel incorrect.",
  TOO_MANY: "Trop de mots de passe incorrects. Réessayez dans quelques minutes.",
  BUSY: "Trop de vérifications en cours. Réessayez dans quelques secondes.",
  NOT_SENT:
    "L'e-mail n'a pas pu partir : cette invitation ne compte pas. Réessayez dans un moment, ou créez le compte sans e-mail, plus bas.",
  UNCONFIRMED:
    "L'envoi n'est pas confirmé : la personne a peut-être reçu l'invitation, qui reste valable. Demandez-lui, et invitez-la de nouveau si elle n'a rien reçu.",
  INVALID: "Valeurs invalides : vérifiez le formulaire.",
} as const;

// The status of a refusal: a wrong password is a bad form, too many of them or a full queue are
// limits.
export const statusOf = (code: "WRONG_PASSWORD" | "TOO_MANY" | "BUSY"): Status =>
  code === "TOO_MANY" ? 429 : code === "BUSY" ? 503 : 400;
export type ErrorCode = keyof typeof errors;

export const id = z.uuid();
export const flag = z.enum(["true", "false"]).transform((value) => value === "true");

// The fields of a form, a repeated field such as checkboxes kept as a list.
export async function formOf(c: Context<AdminEnv>): Promise<Record<string, string | string[]>> {
  const body = await c.req.parseBody({ all: true });
  const fields: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(body)) {
    if (typeof value === "string") {
      fields[name] = value;
    } else if (Array.isArray(value)) {
      fields[name] = value.filter((item): item is string => typeof item === "string");
    }
  }
  return fields;
}

export const listOf = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

// After an action, the browser goes back to the list, so reloading does not repeat it.
export const back = (c: Context<AdminEnv>, path: string, notice: Notice) =>
  c.redirect(`${path}?done=${notice}`, 303);

export const feedbackOf = (c: Context<AdminEnv>): Feedback => {
  const notice = c.req.query("done");
  return notice !== undefined && isNotice(notice) ? { notice: notices[notice] } : {};
};

export const failure = (code: ErrorCode): Feedback => ({ error: errors[code] });
