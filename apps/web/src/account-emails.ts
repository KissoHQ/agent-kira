import type { Email } from "./mailer.ts";

// The emails about the accounts of the team. A name typed by someone is never placed in them: anyone
// who invites could otherwise make KIRA send a text of their choice.

export const firstAdminEmail = (to: string, link: string): Email => ({
  to,
  subject: "Créez votre compte administrateur KIRA",
  text: `Bonjour,

Pour créer le compte administrateur de KIRA, ouvrez ce lien et choisissez votre mot de passe :

${link}

Il est valable une heure et ne sert qu'une fois.

Si vous n'avez rien demandé, ignorez cet e-mail : aucun compte ne sera créé.
`,
});

export const invitationEmail = (to: string, link: string): Email => ({
  to,
  subject: "Votre invitation à rejoindre KIRA",
  text: `Bonjour,

Un administrateur vous invite à rejoindre l'équipe sur KIRA. Ouvrez ce lien pour créer votre compte et choisir votre mot de passe :

${link}

Il est valable 24 heures et ne sert qu'une fois.

Si vous ne connaissez pas KIRA, ignorez cet e-mail : aucun compte ne sera créé.
`,
});

export const newPasswordEmail = (to: string, link: string): Email => ({
  to,
  subject: "Choisissez un nouveau mot de passe KIRA",
  text: `Bonjour,

Pour choisir un nouveau mot de passe KIRA, ouvrez ce lien :

${link}

Il est valable une heure et ne sert qu'une fois.

Si vous n'avez rien demandé, ignorez cet e-mail : votre mot de passe ne change pas.
`,
});

export const emailChangedEmail = (to: string): Email => ({
  to,
  subject: "L'e-mail de votre compte KIRA a été changé",
  text: `Bonjour,

Un administrateur a remplacé cette adresse par une autre pour votre compte KIRA. Vous ne pouvez plus vous connecter avec celle-ci.

Si ce n'était pas prévu, prévenez votre administrateur.
`,
});

export const passwordChangedEmail = (to: string, forgotPage: string): Email => ({
  to,
  subject: "Votre mot de passe KIRA a été changé",
  text: `Bonjour,

Le mot de passe de votre compte KIRA vient d'être changé avec un lien reçu à cette adresse. Toutes les sessions ouvertes ont été fermées.

Si ce n'est pas vous, choisissez tout de suite un nouveau mot de passe : ${forgotPage}
Changez aussi celui de votre messagerie, et prévenez votre administrateur.
`,
});
