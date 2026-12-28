# Data model

The data model stores every request with its provenance and its full history. It is defined in [`packages/core/src/db/schema.ts`](../packages/core/src/db/schema.ts) with Drizzle ORM, and the SQL migrations generated from it are in [`packages/core/drizzle/`](../packages/core/drizzle/). The choice of PostgreSQL and Drizzle is explained in [decision 002](decisions/002-runtime-and-database.md).

## Overview

```mermaid
erDiagram
    organizations ||--o{ contacts : employs
    organizations ||--o{ projects : owns
    projects ||--o{ project_contacts : "worked on by"
    contacts ||--o{ project_contacts : "works on"
    projects ||--o{ project_channels : "identified by"
    projects ||--o{ requests : concerns
    contacts ||--o{ requests : "asked by"
    conversations ||--o{ messages : groups
    requests ||--o{ messages : "discussed in"
    messages ||--o{ attachments : carries
    requests ||--o{ events : "history of"
    requests |o--o{ requests : "duplicate of"
    requests ||--o| request_embeddings : "compared by"
    projects ||--o{ knowledge_articles : "documented by"
    contacts ||--o| staff_accounts : "signs in with"
    staff_accounts ||--o{ staff_sessions : opens
    projects ||--o{ widget_sites : "embedded in"
    projects ||--o| widget_keys : "signs with"
```

A message arrives in a conversation (a Slack thread or an email thread). The agent links it to a request: a new one, or an existing one when the message is a follow-up. Each action on a request adds an event to its history.

## Tables

### `organizations`

A client or internal company.

| Column         | Description                                                                             |
| -------------- | --------------------------------------------------------------------------------------- |
| `name`         | Name of the organization                                                                |
| `email_domain` | Domain of its email addresses, such as `acme.example`. Unique, always lowercase         |
| `archived_at`  | When the client left. Archiving it also archives its projects and disables its contacts |

### `contacts`

A person who writes to the agent.

| Column            | Description                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `organization_id` | Organization of the contact                                                                                                        |
| `name`, `role`    | Name and role, when known                                                                                                          |
| `email`           | Email address. Unique, always lowercase                                                                                            |
| `slack_user_id`   | Slack user ID. Unique                                                                                                              |
| `self_registered` | Added by the agent at the first request or question of a person whose channel proved who they are, and not yet saved by the team   |
| `disabled_at`     | When the contact was disabled, such as a person who left the client. Their messages are then treated as those of an unknown sender |

A contact has at least an email address or a Slack user ID. The agent adds the people whose identity is proved, with this identity alone: they reach the requests they made. When the team gives the email or the Slack ID of such a contact to another one, its requests and messages move there and it is removed. An administrator manages the contacts, their projects and their Slack ID in the web interface, under Administration.

A person is linked to their organization and projects in the web interface, or by:

```bash
pnpm contact:add --email emma.petit@example.com --name "Emma Petit" --organization Acme --project SHOP
```

`--project` can be repeated. An unknown organization or project is refused, with the list of the known ones. Running it again updates the name and organization and adds the projects.

### `projects`

A project followed by the company.

| Column            | Description                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `key`             | Short code used by people, such as `SHOP`: 2 to 10 uppercase characters                                                                                |
| `name`            | Full name                                                                                                                                              |
| `description`     | What the project is about                                                                                                                              |
| `organization_id` | Client organization                                                                                                                                    |
| `archived_at`     | When the project ended. An archived project is no longer identified for a message, and its contacts no longer reach it; its requests stay for the team |

### `project_contacts`

Who works on which project, with an optional `role`. When the sender of a message works on several projects, the project is ambiguous: the agent must not choose one at random. Unlike the history, these links can be removed, by an administrator.

### `project_channels`

A Slack channel, an email address or a widget dedicated to one project (`channel`, `external_id`; for a widget, the project key it is embedded with). A message received there belongs to that project, without asking the language model. An administrator adds and removes them in the web interface.

### `conversations`

A logical group of messages.

| Column        | Description                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `channel`     | `SLACK`, `EMAIL` or `WIDGET`                                                                                                 |
| `external_id` | Slack thread (channel ID and thread timestamp), Message-ID of the first email, or hash of the token of a widget conversation |
| `subject`     | Subject of the email thread                                                                                                  |

### `messages`

A message received or sent, on any channel.

| Column              | Description                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `conversation_id`   | Conversation of the message. It must be on the same channel                                                         |
| `channel`           | `SLACK`, `EMAIL` or `WIDGET`                                                                                        |
| `external_id`       | Slack message (channel ID and timestamp), email Message-ID, or a random ID for a widget message                     |
| `direction`         | `INBOUND` (received) or `OUTBOUND` (sent by the agent)                                                              |
| `request_id`        | Request the message belongs to, once identified                                                                     |
| `author_contact_id` | Contact who wrote the message, set only when the channel verified a known sender                                    |
| `sender`            | Sender as given by the channel: email address or Slack user ID                                                      |
| `subject`           | Email subject                                                                                                       |
| `body_text`         | Text of the message                                                                                                 |
| `raw`               | Original payload received from the channel, to always be able to go back to the source, up to 25 MB for an email    |
| `is_cut`            | Whether only the beginning of the message was read, because of its size                                             |
| `in_reply_to`       | External ID of the message it answers: the email Message-ID, or the Slack message an answer of the agent replies to |
| `sent_at`           | When the author sent it                                                                                             |
| `received_at`       | When the system received it                                                                                         |
| `handled_at`        | When the system finished with an inbound message. Empty while it waits to be handled, so a restart handles it again |
| `handling_attempts` | Attempts to handle the message, counted when they start                                                             |
| `pending_reply`     | The answer to an inbound message, kept from the moment it is handled until the channel has sent it                  |

A message is stored only once for a given channel and external ID, so an email processed twice does not create a second request.

### `attachments`

Files attached to a message: `filename`, `content_type`, `size_bytes`, and `storage_ref`, the name of the stored file in `ATTACHMENTS_DIR`, empty when only the metadata is kept. The widget stores the files it receives, under random names; email attachments are only described. A stored file is deleted by the daily purge `ATTACHMENT_RETENTION_DAYS` after its request was resolved or closed, 7 days by default, or after it was received when its message belongs to no request. An administrator can delete it earlier: its row stays, with an empty `storage_ref`.

### `files_to_delete`

The files to delete from `ATTACHMENTS_DIR`: `storage_ref`, their name there. A file is listed in the same transaction that forgets it, whether at the end of its retention, by an administrator or with the data of a person, and leaves the list once it is gone from the folder. The purge tries those that are left each time it runs.

It is not linked to the other tables.

### `requests`

A structured request.

| Column                            | Description                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `number`                          | Sequential number, shown to people as a reference such as `REQ-0042`                                         |
| `project_id`                      | Project concerned. Empty while it is unknown                                                                 |
| `requester_contact_id`            | Who made the request                                                                                         |
| `type`                            | `BUG`, `FEATURE_REQUEST`, `CHANGE_REQUEST`, `EVOLUTION`, `SUPPORT`, `FOLLOW_UP`, `STATUS_REQUEST` or `OTHER` |
| `status`                          | `NEW` (default), `IN_PROGRESS`, `WAITING_FOR_INFO`, `RESOLVED` or `CLOSED`                                   |
| `priority`                        | `LOW`, `MEDIUM`, `HIGH` or `CRITICAL`. Empty when it cannot be estimated                                     |
| `title`, `summary`, `description` | Content extracted from the messages                                                                          |
| `source_channel`                  | Channel of the first message                                                                                 |
| `confidence`                      | Confidence of the agent in its classification, from 0 to 1                                                   |
| `needs_review`                    | The request waits for a human validation                                                                     |
| `duplicate_of_request_id`         | Request about the same problem, when there is one. Seen by the team only                                     |
| `duplicate_confirmed`             | A person confirmed the duplicate: it follows the status of the other request                                 |
| `search`                          | Computed by the database from the title, summary and description, for text search                            |

The `search` column uses the French configuration of PostgreSQL, so a search for "paiements" also finds "paiement". A word found in the title ranks above a word found in the summary, which ranks above the description.

### `request_embeddings`

The meaning of a request, to find the ones about the same problem ([decision 007](decisions/007-duplicates-and-reliability.md#finding-duplicates)). Only the server reads it.

| Column            | Description                                                                  |
| ----------------- | ---------------------------------------------------------------------------- |
| `request_id`      | The request. Its row goes with it, and with the erasure of its sender        |
| `embedding_model` | Model that computed the vector. Another model computes it again              |
| `text_hash`       | Hash of the title and summary, so a change of them computes the vector again |
| `embedding`       | Vector of 1024 numbers (pgvector)                                            |

### `events`

The history of each request.

| Column             | Description                                                                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `request_id`       | Request concerned                                                                                                                                                                             |
| `type`             | `CREATED`, `CLASSIFIED`, `UPDATED`, `STATUS_CHANGED`, `MESSAGE_ADDED`, `CLARIFICATION_REQUESTED`, `REVIEW_REQUESTED`, `REVIEWED`, `MARKED_DUPLICATE`, `DUPLICATE_REJECTED` or `MESSAGE_MOVED` |
| `actor_type`       | Who acted: `AGENT`, `HUMAN` or `SYSTEM`                                                                                                                                                       |
| `actor_contact_id` | The person, when a human acted                                                                                                                                                                |
| `channel`          | Channel the action came from                                                                                                                                                                  |
| `message_id`       | Message that caused the event                                                                                                                                                                 |
| `data`             | Details: changed values, classification, confidence, reason, or why a person must look, with the question passed to them (`REVIEW_REQUESTED`)                                                 |

Events can only be added. A database trigger rejects any update or deletion, so the history cannot be rewritten. The one exception is `pnpm contact:erase`, run as the owner of the database: it removes the texts of a person from `data` (a title, a question, changed texts), in a transaction that sets `request_agent.erasing`. The roles of the application have no right to update events at all.

### `staff_accounts`

The account of a member of the team on the web interface. It belongs to a contact, so the history names the person who reviewed or changed a request.

| Column                | Description                                                                                                                                                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contact_id`          | The contact of the person. One account per contact                                                                                                                      |
| `password_hash`       | Argon2id hash of the password, with its parameters and salt                                                                                                             |
| `password_changed_at` | When the password was last set. The browsers that signed in before are no longer known ([decision 008](decisions/008-web-interface.md#a-stranger-who-fails-on-purpose)) |
| `role`                | `ADMIN`, who manages the clients, projects, contacts, channels and accounts, or `MEMBER`, who handles the requests                                                      |
| `disabled_at`         | When the account was disabled. It can then no longer be signed in, and its sessions end                                                                                 |

The first administrator is created from the sign-in page with a link sent by email ([`staff_links`](#staff_links)), or with `pnpm staff:add --role admin`. The other accounts are managed by an administrator in the web interface. A new password, given by the command, by an administrator or with a link, ends every session of the person; it never enables a disabled account again. At least one enabled administrator always remains.

### `staff_sessions`

A signed-in session of the web interface.

| Column         | Description                                                             |
| -------------- | ----------------------------------------------------------------------- |
| `contact_id`   | The account of the session                                              |
| `token_hash`   | SHA-256 hash of the token kept in the cookie. The token is never stored |
| `expires_at`   | End of the session, 8 hours after it was opened                         |
| `revoked_at`   | When the person signed out, or when all their sessions were ended       |
| `last_seen_at` | Last use of the session. A session not used for 1 hour ends             |

The web interface never deletes a row: a session that signed out is marked as revoked. The daily purge (`pnpm db:purge`, or the service `purge` on the server), which has a role of its own, deletes the sessions that ended more than 30 days ago.

### `staff_links`

A link sent by email, with which a person chooses the password of their account ([decision 008](decisions/008-web-interface.md#links-sent-by-email)).

| Column         | Description                                                                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `purpose`      | `FIRST_ADMIN`, `INVITATION` or `NEW_PASSWORD`                                                                                                            |
| `email`        | Where the link was sent. A link to an account whose email changed no longer works                                                                        |
| `name`, `role` | Of the account to create, for an invitation                                                                                                              |
| `invited_by`   | The administrator who invited the person. The invitation ends when they no longer manage the team, or have a new password                                |
| `token_hash`   | SHA-256 hash of the token of the link. The token is never stored                                                                                         |
| `expires_at`   | End of the link: 1 hour after it was created, 24 hours for an invitation                                                                                 |
| `closed_at`    | When the link was used, withdrawn or replaced, could not be sent, or lost its reason, such as an invitation to an email that became the one of a contact |

An account exists only once the person used their link. The daily purge deletes the links that ended more than a day ago.

### `mailbox_cursors`

How far the agent has read an IMAP mailbox, so it finds the new emails even when a person already opened them in their mail client.

| Column         | Description                                                                               |
| -------------- | ----------------------------------------------------------------------------------------- |
| `mailbox`      | The account, server and folder, such as `imap://agent@example.com@imap.example.com/INBOX` |
| `uid_validity` | UIDVALIDITY of the folder when the cursor was saved                                       |
| `last_uid`     | UID of the last email handed over to the agent                                            |

It is not linked to the other tables.

### `slack_cursors`

Until when every message sent to the agent on Slack was received, so the server finds those sent while it was off. Only the server reads and writes it.

| Column           | Description                                      |
| ---------------- | ------------------------------------------------ |
| `workspace`      | ID of the Slack workspace, such as `T0123456789` |
| `received_until` | Nothing written before this time is missing      |

It is not linked to the other tables.

### `channel_settings`

The account of Slack and of the mailbox, given in the web interface: one row per channel, which wins over the environment of the installation. The web interface writes `sealed_keys` and cannot read it.

| Column          | Description                                                                                                                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channel`       | `SLACK` or `EMAIL`                                                                                                                                                                                |
| `options`       | What is not secret: for the mailbox, its address, its provider and its servers. Empty once unplugged                                                                                              |
| `sealed_keys`   | The keys, encrypted with `SETTINGS_SECRET` for these options: they do not open next to others. Empty once unplugged                                                                               |
| `updated_at`    | When it was saved. The server compares it with the settings it runs with                                                                                                                          |
| `has_keys`      | Whether there are keys, for the web interface, which cannot read them                                                                                                                             |
| `answers_since` | Set when the channel is plugged in again after an unplug, or for another mailbox: what was written before is left to the team. For another Slack workspace, the server sees it in `slack_cursors` |

### `channel_states`

What the server tells about each channel, for the web interface: `state` (`OFF`, `CONNECTING`, `ON` or `PROBLEM`) with its `problem` and since when (`since`), `source` of the settings (`SITE` or `INSTALLATION`), `label` (the Slack workspace or the address), `settings_at`, the `updated_at` of the settings in use, and `seen_at`, when the server last wrote. Only the server writes there, with the database role it shares with the agent.

### `widget_sites`

The sites allowed to show the widget, given in the web interface: `project_id` and `origin`, such as `https://portal.example.com`, unique together. A row is deleted when the site is removed.

### `widget_keys`

The key that signs who is signed in to the applications of a project: `project_id` and `sealed_key`, encrypted like those above. The web interface writes it and cannot read it, but for `has_key`, which tells whether there is one. `sealed_key` is empty once the last site of the project is removed: the row stays, so a key of the installation it replaced does not count again.

### `account_mailbox`

The mailbox that sends the links of the accounts, when an administrator gave another one than the installation: a single row, with `options` (its address and its server) and `sealed_keys`. Only the web interface has rights on it, and it reads the password back to send the emails.

### `model_ends`

The day the service that runs a model in use will stop it. The server asks the service each day, and only the server writes it; the web interface tells the administrators ([Web interface](../README.md#web-interface)).

| Column    | Description                                                                          |
| --------- | ------------------------------------------------------------------------------------ |
| `use`     | `CHAT`, the model that writes and classifies, or `EMBEDDING`, the one of the vectors |
| `model`   | Name of the model in the settings. Another model starts without a known end          |
| `ends_on` | Day of the end, or null when the service announced none, as for a model of Ollama    |

It is not linked to the other tables.

### `knowledge_articles`

A help article of a project. The agent answers questions on how to use a product from the articles of the sender's projects ([decision 010](decisions/010-knowledge-base.md)).

| Column            | Description                                                                                                                         |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `project_id`      | Project the article documents                                                                                                       |
| `source`          | Where the article comes from, such as `PORTAL/factures.md`. Unique per project: importing the same source again updates the article |
| `title`, `body`   | The article, at most 8000 characters                                                                                                |
| `embedding_model` | Model that computed the vector. A search only compares vectors of its own model                                                     |
| `embedding`       | Vector of 1024 numbers (pgvector), with an HNSW index for the cosine distance                                                       |

Articles are added and updated with `pnpm kb:import`, and removed with `pnpm kb:remove`, which connects as the owner: the application roles cannot delete them.

## Conventions

- Identifiers are UUIDv7, generated by PostgreSQL: unique and ordered by creation time.
- Dates are stored with their time zone.
- Fixed lists of values (types, statuses, priorities, channels) are PostgreSQL enumerations. A value can be added later with a migration.
- `created_at` is set by the database. `updated_at` is set by the application on each update.

## Changing the model

1. Edit `packages/core/src/db/schema.ts`.
2. Generate the migration, then read the SQL file it creates in `packages/core/drizzle/`:

   ```bash
   pnpm db:generate --name describe_the_change
   ```

3. Apply it to the development database:

   ```bash
   pnpm db:migrate
   ```

The tests apply the migrations to the test database automatically.

## Demo data

`pnpm db:seed` inserts fictitious data, and running it again updates the same rows instead of duplicating them:

| Project  | Organization | Contacts                   | Dedicated channel                              |
| -------- | ------------ | -------------------------- | ---------------------------------------------- |
| `SHOP`   | Acme         | Alice Martin, Chloé Durand | Slack channel `C000000SHOP`                    |
| `CRM`    | Acme         | Alice Martin, Chloé Durand | None                                           |
| `PORTAL` | Globex       | Bruno Leroy, Chloé Durand  | Email address `portal-support@initech.example` |

Alice Martin works on two projects, so her messages exercise the ambiguity handling.
