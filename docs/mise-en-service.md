# Remettre KIRA en service

Ce guide part d'une KIRA **déjà installée mais vide** : aucun compte, aucun client, aucun canal branché. À la fin, elle répond sur Slack, par e-mail et sur un site.

Il s'adresse à une personne qui n'a jamais vu KIRA. Suivez les étapes dans l'ordre. Chacune dit quoi faire, où, et ce que vous devez voir avant de passer à la suivante.

KIRA n'est pas encore installée sur un serveur ? Commencez par la partie [Deployment](../README.md#deployment) du README, en anglais.

## Vue d'ensemble

| Étape                                                                    | Où                            | Obligatoire                  |
| ------------------------------------------------------------------------ | ----------------------------- | ---------------------------- |
| [1. Réunir ce qu'il faut](#1-réunir-ce-quil-faut)                        | —                             | Oui                          |
| [2. Remplir les réglages](#2-remplir-les-réglages-dans-dokploy)          | Dokploy                       | Oui                          |
| [3. Créer le premier administrateur](#3-créer-le-premier-administrateur) | Site de KIRA                  | Oui                          |
| [4. Ajouter le client et le projet](#4-ajouter-le-client-et-le-projet)   | Site de KIRA                  | Oui                          |
| [5. Inviter l'équipe](#5-inviter-léquipe)                                | Site de KIRA                  | Non                          |
| [6. Brancher Slack](#6-brancher-slack)                                   | Slack, puis site de KIRA      | Au moins un des trois canaux |
| [7. Brancher l'e-mail](#7-brancher-le-mail)                              | Google, puis site de KIRA     | Au moins un des trois canaux |
| [8. Brancher le widget](#8-brancher-le-widget)                           | Site de KIRA, puis votre site | Au moins un des trois canaux |
| [9. Ajouter des articles d'aide](#9-ajouter-des-articles-daide)          | Serveur                       | Non                          |
| [10. Vérifier que tout marche](#10-vérifier-que-tout-marche)             | Partout                       | Oui                          |

En cas de problème : [Pannes](#pannes). Pour repartir de zéro : [Tout débrancher et tout effacer](#tout-débrancher-et-tout-effacer).

### Les mots de ce guide

- **Dokploy** : le site d'où l'on gère le serveur. On y règle, démarre et répare KIRA.
- **Site de KIRA** : le site où l'équipe lit et traite les demandes. Son adresse est écrite dans Dokploy, sur la ligne `WEB_PUBLIC_ORIGIN`.
- **Canal** : un moyen d'écrire à KIRA. Il y en a trois : Slack, l'e-mail et le widget.
- **Widget** : la bulle d'aide posée sur un site internet.
- **Conteneur** : une partie de KIRA qui tourne sur le serveur. Il y en a cinq : `web` (le site), `server` (les canaux), `agent` (l'IA), `postgres` (les données), `purge` (l'effacement automatique). Un sixième, `migrate`, prépare la base à chaque déploiement puis s'arrête : c'est normal.

### À ne pas mélanger

**Deux endroits pour les réglages.** Les clés de Slack, la boîte e-mail de KIRA et les sites du widget se donnent **sur le site de KIRA**, jamais dans Dokploy. Dokploy ne sert qu'aux réglages de l'étape 2.

**Trois adresses e-mail différentes.**

| Adresse                           | À quoi elle sert                                                             | Où la donner                              |
| --------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------- |
| La boîte **des demandes**         | Les clients y écrivent. KIRA lit **tous** ses e-mails et y répond            | Site de KIRA, étape 7                     |
| La boîte **d'envoi**              | Elle envoie les invitations et les liens de mot de passe. KIRA ne la lit pas | Dokploy, lignes `WEB_SMTP_…`, étape 2     |
| L'adresse de **l'administrateur** | La personne s'en sert pour se connecter au site de KIRA                      | Dokploy, ligne `WEB_ADMIN_EMAIL`, étape 2 |

La boîte des demandes ne doit jamais être une boîte personnelle : KIRA répondrait à tous ceux qui y écrivent. L'adresse de l'administrateur ne doit ni être cette boîte, ni y être transférée.

## 1. Réunir ce qu'il faut

- [ ] Un accès à Dokploy, avec le droit de modifier et de déployer KIRA.
- [ ] L'adresse e-mail de la personne qui sera administratrice.
- [ ] Une boîte d'envoi. Avec Gmail, il faut pouvoir y activer la validation en deux étapes.
- [ ] Une clé OpenAI, si celle en place ne convient plus. Chaque message traité est facturé à son propriétaire.
- [ ] Pour Slack : un espace Slack où vous avez le droit d'installer une application.
- [ ] Pour l'e-mail : une boîte neuve, réservée à KIRA.
- [ ] Pour le widget : l'adresse du site, et une personne qui peut modifier ses pages.
- [ ] Pour les sauvegardes et les articles d'aide : un accès au serveur en ligne de commande, ou une personne qui l'a.

Gardez les mots de passe et les clés dans un gestionnaire de mots de passe. Ne les envoyez ni par message, ni dans une capture d'écran. La page **Environment** de Dokploy les affiche : ne la photographiez pas.

## 2. Remplir les réglages dans Dokploy

**Où :** Dokploy → **Projects** → le projet de KIRA → son service → onglet **Environment**.

Chaque ligne s'écrit `NOM=valeur`, sans espace autour du `=`. Une ligne qui commence par `#` est un commentaire. Ne remplacez jamais toute la page : modifiez seulement les lignes ci-dessous.

### Lignes à remplir

| Ligne               | Ce qu'il faut mettre                                                                                 | Exemple inventé                 |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------- |
| `WEB_ADMIN_EMAIL`   | L'adresse de l'administrateur. Elle seule pourra créer le premier compte, puis la ligne ne sert plus | `dana.support@team.example`     |
| `WEB_SMTP_HOST`     | Le serveur de la boîte d'envoi                                                                       | `smtp.gmail.com`                |
| `WEB_SMTP_PORT`     | Son port. Vide, c'est `587`, qui convient à Gmail                                                    | _(vide)_                        |
| `WEB_SMTP_USER`     | L'adresse de la boîte d'envoi                                                                        | `the-sending-address@gmail.com` |
| `WEB_SMTP_PASSWORD` | Avec Gmail, un **mot de passe d'application** (voir ci-dessous), écrit sans espaces                  | `abcdefghijklmnop`              |
| `WEB_SMTP_FROM`     | L'adresse affichée comme expéditeur. Vide, c'est celle de `WEB_SMTP_USER`                            | _(vide)_                        |
| `SETTINGS_SECRET`   | Une suite de 64 caractères tirée au hasard. **Si la ligne est déjà remplie, n'y touchez pas**        | _(voir ci-dessous)_             |

> **Tout ou rien.** Remplissez ensemble `WEB_SMTP_HOST`, `WEB_SMTP_USER` et `WEB_SMTP_PASSWORD`, ou laissez **toutes** les lignes `WEB_SMTP_…` vides. Avec une partie seulement, le site de KIRA ne démarre pas.

**Créer le mot de passe d'application Gmail**

1. Connectez-vous à Google avec la **boîte d'envoi**. Vérifiez en haut à droite que c'est bien ce compte.
2. Activez la validation en deux étapes : <https://myaccount.google.com/signinoptions/twosv>
3. Ouvrez <https://myaccount.google.com/apppasswords>, donnez un nom, par exemple `KIRA envoi`, et créez.
4. Copiez les 16 lettres, sans espaces, dans `WEB_SMTP_PASSWORD`. Google ne les affiche qu'une fois.

Le mot de passe habituel du compte ne marche pas ici. S'il change un jour, Google annule aussi les mots de passe d'application : il faut alors en créer un autre.

**Créer `SETTINGS_SECRET`, si la ligne est vide ou absente**

Cette valeur chiffre les clés données sur le site de KIRA. Sans elle, le site refuse d'enregistrer les clés de Slack, de l'e-mail et du widget. Dans un terminal, sur votre ordinateur :

```bash
openssl rand -hex 32
```

Copiez **la suite affichée**, pas la commande, juste après `SETTINGS_SECRET=`. Gardez-en une copie dans votre gestionnaire de mots de passe. Si cette valeur change plus tard, les clés déjà enregistrées ne sont plus lisibles et il faut les redonner.

Sans `openssl`, cette commande donne le même genre de suite dans le terminal du conteneur `web` ([comment l'ouvrir](#ouvrir-le-terminal-dun-conteneur)) :

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

### La clé OpenAI

Elle permet à KIRA de comprendre les messages et d'y répondre. Si une clé est en place et que son propriétaire accepte de payer, ne changez rien. Pour la remplacer :

1. Ouvrez <https://platform.openai.com/api-keys>, créez une clé et copiez-la.
2. Collez-la après `OPENAI_API_KEY=`. Si la ligne `EMBEDDING_API_KEY` contenait la même ancienne clé, remplacez-la là aussi : elle sert à la recherche.

Ne changez pas les lignes `OPENAI_MODEL` et `EMBEDDING_MODEL` : tous les modèles ne conviennent pas à KIRA.

### Lignes à laisser vides

`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, toutes les lignes `EMAIL_…`, `WIDGET_ALLOWED_ORIGINS` et `WIDGET_IDENTITY_SECRETS`. Les canaux se branchent sur le site de KIRA, étapes 6 à 8.

### Lignes à ne pas toucher

| Lignes                                                                                               | Pourquoi                                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `POSTGRES_PASSWORD`, `DATABASE_URL`, `APP_DATABASE_URL`, `SERVER_DATABASE_URL`, `PURGE_DATABASE_URL` | L'accès aux données. Une erreur ici arrête toute KIRA          |
| `AGENT_PASSWORD`                                                                                     | Le mot de passe entre deux parties de KIRA                     |
| `WEB_PUBLIC_ORIGIN`, `WIDGET_PUBLIC_ORIGIN`                                                          | Les deux adresses publiques : celle du site et celle du widget |
| `WEB_TRUST_PROXY`, `WIDGET_TRUST_PROXY`                                                              | Doivent rester à `true` derrière Dokploy                       |
| `MODEL_PROVIDER`, `EMBEDDING_PROVIDER`                                                               | Le choix du service d'IA                                       |

Le rôle de chaque ligne est décrit dans [Configuration](../README.md#configuration), en anglais.

### Appliquer

1. Cliquez sur **Save**. Rien n'est encore appliqué.
2. Onglet **General** → **Deploy**.
3. Onglet **Deployments** : attendez **Done** sur la première ligne.
4. Ouvrez le site de KIRA. Laissez-lui une minute après le déploiement.

**Vous devez voir :** la page de connexion, avec le lien « Créer le compte administrateur ».

> **Ce que fait Deploy.** Il applique les réglages, mais installe aussi la dernière version de KIRA, et coupe le site et le widget environ une minute. Si KIRA contient de vraies données, [faites d'abord une copie](#faire-une-copie) et choisissez un moment calme.

**« Done » ne suffit pas** : Dokploy l'affiche même quand le site ne démarre pas ensuite. Vérifiez toujours en ouvrant le site. S'il répond `404 page not found`, allez à [Pannes](#pannes).

## 3. Créer le premier administrateur

### Avec la boîte d'envoi (conseillé)

1. Sur la page de connexion, cliquez sur « Créer le compte administrateur ».
2. Donnez **exactement** l'adresse écrite dans `WEB_ADMIN_EMAIL`, puis « Recevoir le lien ».
3. Ouvrez l'e-mail reçu et cliquez sur le lien. Il marche une seule fois, pendant une heure.
4. Donnez votre nom et un mot de passe d'au moins 15 caractères, puis « Créer mon compte ».
5. Connectez-vous.

**Vous devez voir :** un menu avec « Demandes », « À revoir », « Administration » et « Mon compte ».

La page dit que « KIRA n'arrive pas à envoyer d'e-mails en ce moment » ? La boîte d'envoi est mal réglée, le plus souvent son mot de passe. Corrigez les lignes `WEB_SMTP_…` dans Dokploy, puis **Save** et **Deploy**.

Rien reçu ? Regardez dans les courriers indésirables. Pour toute autre adresse que celle de `WEB_ADMIN_EMAIL`, la page affiche la même réponse mais n'envoie rien : vérifiez l'orthographe.

### Sans boîte d'envoi

Laissez vides `WEB_ADMIN_EMAIL` et toutes les lignes `WEB_SMTP_…`. Dans le terminal du conteneur `web` ([comment l'ouvrir](#ouvrir-le-terminal-dun-conteneur)), avec votre adresse et votre nom :

```bash
node packages/core/scripts/add-staff.ts --email dana.support@team.example --name "Dana Support" --role admin
```

La commande demande deux fois le mot de passe, sans l'afficher. Elle répond `Account of … saved.` Connectez-vous ensuite sur le site.

La même commande dépanne un administrateur qui a perdu son mot de passe.

## 4. Ajouter le client et le projet

Un **client** est une entreprise. Un **projet** est ce dont parlent les demandes, par exemple un site ou une application. KIRA range chaque demande dans un projet, et le widget en exige un.

1. « Administration » → « Clients » → « Nouveau client » : donnez le nom, puis « Ajouter le client ». Le domaine e-mail est facultatif.
2. « Administration » → « Projets » → « Nouveau projet » :
   - **Code** : 2 à 10 lettres ou chiffres, en commençant par une lettre, par exemple `PORTAL`. **Il ne pourra plus être changé.**
   - **Nom** : celui que l'équipe reconnaît.
   - **Description** : une phrase sur ce que fait le projet. Elle est facultative.
   - **Client** : celui que vous venez de créer.
3. « Ajouter le projet ».

**Vous devez voir :** le projet dans la liste, avec l'état « Actif ».

Il n'est pas nécessaire de créer les contacts à la main : KIRA ajoute une personne à sa première demande, quand le canal prouve qui elle est. Pour lui ouvrir les demandes d'un projet, ouvrez ensuite sa fiche dans « Administration » → « Contacts », cochez le projet, puis « Enregistrer ». Si elle écrit depuis un site, cochez aussi le projet de ce site : sinon, le widget ne la reconnaît plus.

## 5. Inviter l'équipe

« Administration » → « Équipe » → « Inviter une personne » : e-mail, nom, rôle, puis **votre** mot de passe KIRA et « Envoyer l'invitation ». La personne reçoit un lien valable 24 heures et choisit son mot de passe.

| Rôle               | Peut                                                                        |
| ------------------ | --------------------------------------------------------------------------- |
| **Membre**         | Lire et traiter les demandes                                                |
| **Administrateur** | La même chose, et gérer les clients, les projets, les canaux et les comptes |

Sans boîte d'envoi, la page propose « Nouveau compte » : vous choisissez le premier mot de passe et le donnez à la personne par un moyen sûr.

Prévoyez deux administrateurs : si l'un est absent, l'autre peut réparer.

## 6. Brancher Slack

Brancher ou débrancher un canal redémarre la partie de KIRA qui reçoit les messages : les autres canaux s'arrêtent aussi, moins d'une minute.

**Où :** « Administration » → « Canaux » → ligne Slack → « Brancher ». Gardez cette page ouverte pendant que vous travaillez sur le site de Slack.

1. **Créer l'application.** Cliquez sur « Ouvrir Slack ». Le site de Slack s'ouvre, déjà rempli. Choisissez votre espace, puis **Next** et **Create**. Si l'application existe déjà, ouvrez-la depuis <https://api.slack.com/apps>.
2. **Première clé.** Menu **OAuth & Permissions** : cliquez sur **Install**, acceptez, puis copiez **Bot User OAuth Token**. Elle commence par `xoxb-`.
3. **Deuxième clé.** Menu **Basic Information**, partie **App-Level Tokens** : **Generate Token and Scopes**, donnez un nom, ajoutez `connections:write`, validez et copiez. Elle commence par `xapp-`.
4. **Sur le site de KIRA**, collez la première clé dans « Première clé », la deuxième dans « Deuxième clé », donnez votre mot de passe KIRA, puis « Tester et brancher ».
5. **Dans Slack**, dans chaque canal où KIRA doit répondre, écrivez `/invite @KIRA`. Si l'application porte un autre nom, utilisez ce nom.

**Vous devez voir :** « Slack a accepté les deux clés », puis, en moins d'une minute, l'état « Branché » avec le nom de l'espace.

KIRA répond quand on la mentionne (`@KIRA`), en message privé, et à la suite d'un fil où elle a déjà répondu à la même personne. Elle ignore les autres messages du canal et ne les garde pas.

Pour réserver un canal Slack à un projet : « Canaux » → « Réserver un canal à un projet », avec l'identifiant du canal, par exemple `C012AB3CD`. KIRA n'a alors plus à deviner le projet.

## 7. Brancher l'e-mail

**Avant de commencer :** ouvrez la boîte des demandes et marquez tous ses e-mails comme lus, y compris ceux de bienvenue de Google. KIRA répond aux e-mails non lus.

**Où :** « Administration » → « Canaux » → ligne E-mail → « Brancher ».

### Avec Gmail (conseillé)

1. Choisissez « Gmail ».
2. Créez un mot de passe d'application pour la **boîte des demandes**, comme à l'étape 2. Ce n'est pas celui de la boîte d'envoi.
3. Remplissez « Adresse réservée à KIRA » et « Mot de passe d'application », donnez votre mot de passe KIRA, puis « Tester et brancher ».

### Avec un autre fournisseur

Choisissez « Autre fournisseur ». Il faut en plus le nom du serveur qui reçoit (IMAP, port 993) et celui du serveur qui envoie (SMTP, port 587) : votre fournisseur les donne dans son aide. KIRA ne peut alors pas vérifier qui écrit, et chaque demande attend votre équipe.

Microsoft 365 et Outlook ne sont pas encore possibles.

**Vous devez voir :** « La boîte a accepté le mot de passe », puis, en moins d'une minute, l'état « Branché ».

Si la page parle d'e-mails non lus, marquez-les comme lus et recommencez. Ne cochez « Répondre aussi aux e-mails non lus » que si vous voulez vraiment que KIRA y réponde.

## 8. Brancher le widget

**Où :** « Administration » → « Canaux » → ligne Widget → « Brancher ».

1. « Ajouter un site » : choisissez le projet, donnez l'adresse du site, par exemple `https://portail.exemple.fr`, votre mot de passe KIRA, puis « Ajouter le site ».
2. « Copier le code », puis envoyez ce code à la personne qui s'occupe du site. Elle le colle dans les pages où la bulle doit apparaître.
3. **Reconnaître les clients (conseillé).** Si les visiteurs se connectent à votre site, cliquez sur « Créer la clé et la notice pour le développeur ». Copiez la notice **tout de suite** : la clé ne sera plus jamais affichée. Donnez-la au développeur par un moyen sûr. Sans cette étape, KIRA ne sait pas qui écrit et chaque demande attend votre équipe.

**Vous devez voir :** une fois la notice copiée, revenez à « Canaux ». La ligne Widget passe à « Branché » en moins d'une minute, et la bulle apparaît en bas à droite des pages du site.

Le widget n'a pas de bouton « Débrancher » : retirez ses sites un par un avec « Retirer ». Le détail pour les développeurs est dans [widget.md](widget.md), en anglais.

## 9. Ajouter des articles d'aide

Facultatif. KIRA s'en sert pour répondre aux questions sur l'utilisation d'un produit. Quand aucun article ne répond, elle en fait une demande que l'équipe traite.

Cette étape demande un accès au serveur en ligne de commande. Elle est décrite dans [Knowledge base](../README.md#knowledge-base), en anglais.

## 10. Vérifier que tout marche

Faites un essai par canal branché. La réponse peut prendre quelques minutes.

| Canal      | Quoi faire                                                                                           | Ce que vous devez voir                                                     |
| ---------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **Slack**  | Dans un canal où KIRA est invitée : `@KIRA Bonjour, le bouton Payer ne marche plus depuis ce matin.` | Une réaction 👀 sur le message, puis une réponse dans le fil, avec `REQ-…` |
| **E-mail** | Depuis une **autre** adresse que celles de ce guide, écrivez le même texte à la boîte des demandes   | Une réponse dans le même échange, avec `REQ-…` dans l'objet                |
| **Widget** | Sur le site, ouvrez la bulle, choisissez « Bug » et envoyez le même texte                            | La réponse dans la bulle, avec la référence et le statut                   |

Puis, sur le site de KIRA :

- [ ] Les demandes sont dans « Demandes » ou dans « À revoir ». Une demande à revoir n'est pas une panne : KIRA n'est pas sûre, et la page dit pourquoi.
- [ ] Dans « Administration » → « Canaux », chaque canal voulu est « Branché ».
- [ ] La ligne « E-mails envoyés à votre équipe » est « Branchée », si vous avez rempli `WEB_SMTP_…`.

Fermez ensuite vos demandes d'essai : ouvrez-les, choisissez le statut « Fermée » et « Enregistrer ».

**Dernière chose : les sauvegardes.** KIRA n'en fait pas toute seule. Voir [Faire une copie](#faire-une-copie), à programmer par exemple chaque jour.

## Pannes

Commencez par lire les journaux : Dokploy → onglet **Logs** → choisissez le conteneur dans la liste. Un réglage faux y est nommé, sans sa valeur, sous `Invalid environment configuration`.

| Ce que vous voyez                                                                       | Cause probable                                                                   | Quoi faire                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Le site affiche `404 page not found`                                                    | Le conteneur `web` ne démarre pas, ou démarre encore                             | Attendre une minute, puis lire les journaux de `web`. Vérifier d'abord : les lignes `WEB_SMTP_…` (la règle « tout ou rien » de l'étape 2), l'adresse de `WEB_ADMIN_EMAIL`, `WEB_PUBLIC_ORIGIN` qui commence par `https://`, et `SETTINGS_SECRET`, vide ou d'au moins 32 caractères |
| Le déploiement est en erreur                                                            | Une ligne obligatoire manque, ou la base n'a pas pu être préparée                | Lire le message avec **View** dans **Deployments**, puis les journaux de `migrate`                                                                                                                                                                                                 |
| L'adresse du widget affiche une erreur `502`                                            | Aucun site n'est ajouté : le widget est éteint                                   | Rien si c'est voulu, sinon l'étape 8. Avec un site ajouté, lire les journaux de `server`                                                                                                                                                                                           |
| « KIRA ne peut pas encore garder de mot de passe ni de clé ici »                        | La ligne est vide dans Dokploy                                                   | [Étape 2](#2-remplir-les-réglages-dans-dokploy), puis **Save** et **Deploy**                                                                                                                                                                                                       |
| « KIRA ne peut plus lire… » les clés, le mot de passe ou la clé d'un projet             | `SETTINGS_SECRET` a changé                                                       | Remettre l'ancienne valeur, ou redonner les clés à chaque canal                                                                                                                                                                                                                    |
| « Slack refuse la première clé » ou « la deuxième clé »                                 | Clé mal copiée, annulée, ou sans le droit `connections:write`                    | Recopier les deux clés depuis la **même** application Slack                                                                                                                                                                                                                        |
| « La boîte refuse le mot de passe »                                                     | Le mot de passe d'application a été supprimé, ou celui du compte Google a changé | En créer un nouveau et le coller sur la page du canal                                                                                                                                                                                                                              |
| « KIRA n'arrive pas à envoyer d'e-mails en ce moment », à la création du premier compte | Les lignes `WEB_SMTP_…` sont fausses                                             | Les corriger dans Dokploy, puis **Save** et **Deploy**                                                                                                                                                                                                                             |
| « KIRA n'arrive plus à envoyer d'e-mails », une fois connecté                           | Le mot de passe de la boîte d'envoi ne marche plus                               | « Canaux » → « E-mails envoyés à votre équipe » → « Changer »                                                                                                                                                                                                                      |
| KIRA est branchée sur Slack mais ne répond pas dans un canal                            | Elle n'y est pas invitée, ou n'est pas mentionnée                                | `/invite @KIRA`, puis écrire en commençant par `@KIRA`                                                                                                                                                                                                                             |
| La bulle n'apparaît pas sur le site                                                     | Le code n'est pas dans la page, ou l'adresse ajoutée n'est pas celle du site     | Comparer l'adresse du navigateur avec celle de « Sites où le widget est autorisé », `https://` compris                                                                                                                                                                             |
| Les messages arrivent mais KIRA n'y répond pas, sur tous les canaux                     | L'IA ne répond pas : clé OpenAI refusée ou compte sans crédit                    | Lire les journaux de `server` et de `agent`, puis vérifier la clé et la facturation chez OpenAI                                                                                                                                                                                    |

Après un changement dans **Environment**, il faut toujours **Save** puis **Deploy**. Un déploiement qui ne corrige pas la cause redonne la même panne.

### Ouvrir le terminal d'un conteneur

Dokploy → onglet **Containers** → les trois points au bout de la ligne du conteneur → **Terminal**.

## Faire une copie

Il faut un terminal **sur le serveur**, pas celui d'un conteneur. Remplacez `NOM` par le nom technique que Dokploy affiche sous le titre du service, par exemple `kira-production-abc123` :

```bash
APP=NOM
cd "/etc/dokploy/compose/$APP/code" &&
  docker volume inspect "${APP}_attachments" --format '{{.Name}}' &&
  docker compose -p "$APP" -f compose.production.yaml exec -T postgres pg_dump -U request_agent request_agent > ~/kira.sql.new &&
  docker run --rm -v "${APP}_attachments":/data:ro -v "$HOME":/backup node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c tar czf /backup/attachments.tgz.new -C /data . &&
  mv ~/kira.sql.new ~/kira.sql &&
  mv ~/attachments.tgz.new ~/attachments.tgz &&
  echo "Copie faite"
```

Vous devez voir `Copie faite`. Sinon, une étape a échoué et la copie précédente reste en place : supprimez alors les fichiers incomplets avec `rm -f ~/kira.sql.new ~/attachments.tgz.new`. `No such file or directory` ou `no such volume` veut dire que `NOM` est faux.

Vérifiez ensuite les deux copies. La première commande doit afficher `PostgreSQL database dump complete`, la seconde la liste des fichiers joints :

```bash
grep "dump complete" ~/kira.sql
tar tzf ~/attachments.tgz
```

Mettez les deux fichiers sur une autre machine, puis supprimez-les du serveur : ils contiennent des données personnelles. Gardez aussi, dans votre gestionnaire de mots de passe, les réglages de la page **Environment**. Sans le même `SETTINGS_SECRET`, les clés des canaux contenues dans la copie sont illisibles.

Pour remettre une copie en place, suivez [Restoring a backup](../README.md#restoring-a-backup), en anglais. Avant de commencer, mettez `kira.sql` et `attachments.tgz` dans le dossier `/etc/dokploy/compose/NOM/code` et restez dans ce dossier. Dans chaque commande, ajoutez `-p NOM` après `docker compose`, et remplacez `kira_attachments` par `NOM_attachments`.

Au moment de démarrer KIRA, ne lancez pas la commande `up`. Sortez d'abord les copies du dossier, que le déploiement vide, puis cliquez sur **Deploy** dans Dokploy :

```bash
mv kira.sql attachments.tgz attachments-replaced.tgz ~/
```

Ce n'est pas fini : après le déploiement, tapez `cd /etc/dokploy/compose/NOM/code` pour revenir dans le nouveau dossier, puis suivez les dernières étapes du README.

## Tout débrancher et tout effacer

Pour rendre KIRA vide, par exemple après des essais. **C'est définitif** : toutes les demandes, tous les messages, contacts, clients, projets, articles d'aide, réglages des canaux et comptes disparaissent, le vôtre compris. S'il y a de vraies données, [faites d'abord une copie](#faire-une-copie).

1. **Débrancher.** « Administration » → « Canaux » : « Débrancher » sur Slack et sur l'e-mail, « Retirer » sur chaque site du widget. Attendez quelques minutes que les réponses en cours se terminent.
2. **Vider les réglages.** Dokploy → **Environment** : effacez ce qui suit le `=` sur `WEB_ADMIN_EMAIL` et **toutes** les lignes `WEB_SMTP_…`, `SLACK_…` et `EMAIL_…`. Faites de même, les deux ensemble, pour `WIDGET_ALLOWED_ORIGINS` et `WIDGET_IDENTITY_SECRETS` : sinon, d'anciens sites resteraient autorisés. Gardez `WIDGET_PUBLIC_ORIGIN` et `WIDGET_TRUST_PROXY`. Remplacez la valeur de `SETTINGS_SECRET` par une nouvelle. Puis **Save**, **Deploy**, et vérifiez que le site s'ouvre.
3. **Effacer les données.** Dans le terminal du conteneur `postgres` :

   ```bash
   psql -U request_agent -d request_agent -P pager=off -v ON_ERROR_STOP=1 -1 \
     -c "insert into files_to_delete (storage_ref) select distinct storage_ref from attachments where storage_ref is not null on conflict do nothing" \
     -c "truncate account_mailbox, channel_settings, channel_states, widget_keys, widget_sites, knowledge_articles, mailbox_cursors, slack_cursors, staff_sessions, staff_links, staff_accounts, attachments, events, messages, request_embeddings, conversations, requests, project_channels, project_contacts, projects, contacts, organizations restart identity"
   ```

   Vous devez voir `TRUNCATE TABLE`. En cas d'erreur, rien n'est effacé.

4. **Effacer les fichiers joints.** Onglet **Containers** → les trois points de `purge` → **Restart**.
5. **Contrôler.** Dans le terminal du conteneur `postgres`, tout doit être à `0` :

   ```bash
   psql -U request_agent -d request_agent -P pager=off -c "select (select count(*) from files_to_delete) as fichiers, (select count(*) from requests) as demandes, (select count(*) from messages) as messages, (select count(*) from contacts) as personnes, (select count(*) from staff_accounts) as comptes, (select count(*) from projects) as projets, (select count(*) from channel_settings) as reglages"
   ```

   Un fichier joint que la base ne connaît pas n'est pas compté ici. KIRA l'efface seule après son délai de conservation, 7 jours sauf autre réglage.

6. **Couper les accès, hors de KIRA.**
   - Google : supprimez les mots de passe d'application sur <https://myaccount.google.com/apppasswords>, pour chaque boîte.
   - Slack : <https://api.slack.com/apps> → l'application → **OAuth & Permissions** → **Revoke All OAuth Tokens**, puis **Basic Information** → **App-Level Tokens** → la clé → **Revoke**.
   - Autre fournisseur d'e-mail : changez le mot de passe de chaque boîte.
   - OpenAI : supprimez la clé si son propriétaire ne doit plus payer, et celle de `EMBEDDING_API_KEY` si elle est différente. KIRA ne répond plus tant qu'une autre n'est pas donnée.
7. **Ce que KIRA n'efface pas.** Les messages restent dans Slack et dans les boîtes e-mail : supprimez-les là-bas. Supprimez aussi les copies devenues inutiles : `kira.sql`, `attachments.tgz`, les mêmes avec `.new` à la fin, et `attachments-replaced.tgz` sur le serveur, celles des onglets **Backups** et **Volume Backups** de Dokploy, et la base `request_agent_replaced`, qui existe si une copie a déjà été remise en place.

Pour effacer une seule personne, et non tout, voir [Erasing a person](../README.md#erasing-a-person), en anglais.
