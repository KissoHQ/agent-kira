import { type SQL, sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

import { storable } from "../messages/storable.ts";

// Every table uses UUIDv7 identifiers: unique and ordered by creation time, which keeps indexes compact.
const id = () =>
  uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

// JSON whose texts can come from a message or from the model: one character that PostgreSQL refuses must
// not stop the whole write.
const storedJson = customType<{ data: unknown; driverData: string }>({
  dataType: () => "jsonb",
  toDriver: (value) => JSON.stringify(storable(value)),
});
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const channel = pgEnum("channel", ["SLACK", "EMAIL", "WIDGET"]);
export const messageDirection = pgEnum("message_direction", ["INBOUND", "OUTBOUND"]);
export const requestType = pgEnum("request_type", [
  "BUG",
  "FEATURE_REQUEST",
  "CHANGE_REQUEST",
  "EVOLUTION",
  "SUPPORT",
  "FOLLOW_UP",
  "STATUS_REQUEST",
  "OTHER",
]);
export const requestStatus = pgEnum("request_status", [
  "NEW",
  "IN_PROGRESS",
  "WAITING_FOR_INFO",
  "RESOLVED",
  "CLOSED",
]);
export const requestPriority = pgEnum("request_priority", ["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
export const eventType = pgEnum("event_type", [
  "CREATED",
  "CLASSIFIED",
  "UPDATED",
  "STATUS_CHANGED",
  "MESSAGE_ADDED",
  "CLARIFICATION_REQUESTED",
  "REVIEW_REQUESTED",
  "REVIEWED",
  "MARKED_DUPLICATE",
  "DUPLICATE_REJECTED",
  "MESSAGE_MOVED",
]);
export const actorType = pgEnum("actor_type", ["AGENT", "HUMAN", "SYSTEM"]);
// An administrator manages the clients, projects, contacts, channels and accounts; a member handles
// the requests.
export const staffRole = pgEnum("staff_role", ["ADMIN", "MEMBER"]);
export const staffLinkPurpose = pgEnum("staff_link_purpose", [
  "FIRST_ADMIN",
  "INVITATION",
  "NEW_PASSWORD",
]);

export const organizations = pgTable(
  "organizations",
  {
    id: id(),
    name: text("name").notNull(),
    // Domain of the organization's email addresses, shown to the team.
    emailDomain: text("email_domain").unique(),
    // A client that left: its projects are archived and its contacts disabled with it.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("organizations_email_domain_lowercase", sql`${t.emailDomain} = lower(${t.emailDomain})`),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: id(),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    name: text("name"),
    email: text("email").unique(),
    slackUserId: text("slack_user_id").unique(),
    role: text("role"),
    // Added by the agent at the first message of a person whose channel proved who they are, and not
    // yet saved by the team: they only reach the requests they made.
    selfRegistered: boolean("self_registered").notNull().default(false),
    // A disabled contact, such as a person who left the client, is treated as an unknown sender.
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("contacts_email_lowercase", sql`${t.email} = lower(${t.email})`),
    check("contacts_has_identity", sql`${t.email} is not null or ${t.slackUserId} is not null`),
    index("contacts_organization_id_idx").on(t.organizationId),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: id(),
    // Short code used by people to name the project, such as SHOP.
    key: text("key").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    organizationId: uuid("organization_id").references(() => organizations.id, {
      onDelete: "set null",
    }),
    // A finished project: no message is filed under it any more, and its requests stay for the team.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check("projects_key_format", sql`${t.key} ~ '^[A-Z][A-Z0-9]{1,9}$'`)],
);

// Who works on which project. A contact linked to several projects makes the project ambiguous.
export const projectContacts = pgTable(
  "project_contacts",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    role: text("role"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.contactId] }),
    index("project_contacts_contact_id_idx").on(t.contactId),
  ],
);

// A Slack channel or an email address dedicated to one project identifies it without the model.
export const projectChannels = pgTable(
  "project_channels",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    channel: channel("channel").notNull(),
    // Slack channel ID or email address.
    externalId: text("external_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("project_channels_channel_external_id_key").on(t.channel, t.externalId),
    index("project_channels_project_id_idx").on(t.projectId),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    channel: channel("channel").notNull(),
    // Slack thread (channel ID and thread timestamp) or Message-ID of the first email.
    externalId: text("external_id").notNull(),
    subject: text("subject"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("conversations_channel_external_id_key").on(t.channel, t.externalId),
    // Target of the messages foreign key that keeps a message on the channel of its conversation.
    unique("conversations_id_channel_key").on(t.id, t.channel),
  ],
);

export const requests = pgTable(
  "requests",
  {
    id: id(),
    // Sequential number shown to people as a reference, such as REQ-0042.
    number: integer("number").notNull().unique().generatedAlwaysAsIdentity(),
    projectId: uuid("project_id").references(() => projects.id),
    requesterContactId: uuid("requester_contact_id").references(() => contacts.id),
    type: requestType("type").notNull(),
    status: requestStatus("status").notNull().default("NEW"),
    priority: requestPriority("priority"),
    title: text("title").notNull(),
    summary: text("summary"),
    description: text("description"),
    sourceChannel: channel("source_channel").notNull(),
    // Confidence of the agent in its classification, from 0 to 1. Empty when a person created the request.
    confidence: real("confidence"),
    needsReview: boolean("needs_review").notNull().default(false),
    // The older request about the same problem, if any. Until a person confirms it, it is only a
    // possible duplicate. Once confirmed, this request follows the status of the original.
    duplicateOfRequestId: uuid("duplicate_of_request_id"),
    duplicateConfirmed: boolean("duplicate_confirmed").notNull().default(false),
    search: tsvector("search")
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          sql`setweight(to_tsvector('french', ${requests.title}), 'A') || setweight(to_tsvector('french', coalesce(${requests.summary}, '')), 'B') || setweight(to_tsvector('french', coalesce(${requests.description}, '')), 'C')`,
      ),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "requests_duplicate_of_request_id_fkey",
      columns: [t.duplicateOfRequestId],
      foreignColumns: [t.id],
    }),
    check("requests_confidence_range", sql`${t.confidence} between 0 and 1`),
    check("requests_not_duplicate_of_itself", sql`${t.duplicateOfRequestId} <> ${t.id}`),
    check(
      "requests_confirmed_duplicate_has_original",
      sql`not ${t.duplicateConfirmed} or ${t.duplicateOfRequestId} is not null`,
    ),
    index("requests_project_id_idx").on(t.projectId),
    // The page of a request lists the requests marked as its duplicates.
    index("requests_duplicate_of_request_id_idx").on(t.duplicateOfRequestId),
    index("requests_requester_contact_id_idx").on(t.requesterContactId),
    index("requests_status_idx").on(t.status),
    index("requests_needs_review_idx")
      .on(t.needsReview)
      .where(sql`${t.needsReview}`),
    index("requests_search_idx").using("gin", t.search),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    conversationId: uuid("conversation_id").notNull(),
    channel: channel("channel").notNull(),
    // Slack message (channel ID and timestamp) or email Message-ID. Unique, so a message is stored once.
    externalId: text("external_id").notNull(),
    direction: messageDirection("direction").notNull(),
    requestId: uuid("request_id").references(() => requests.id),
    authorContactId: uuid("author_contact_id").references(() => contacts.id),
    // Sender as given by the channel: email address or Slack user ID.
    sender: text("sender").notNull(),
    subject: text("subject"),
    bodyText: text("body_text").notNull(),
    // Original payload received from the channel, kept to always be able to go back to the source.
    raw: storedJson("raw").notNull(),
    // Only the beginning of the message was read, because of its size: files are missing from it.
    isCut: boolean("is_cut").notNull().default(false),
    inReplyTo: text("in_reply_to"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    // When the system finished with an inbound message, whatever the outcome. A message still
    // empty after a restart was never handled, and is handled again.
    handledAt: timestamp("handled_at", { withTimezone: true }),
    // Attempts to handle the message, counted when they start, so a message that keeps failing, or
    // that stops the process, is not retried forever.
    handlingAttempts: integer("handling_attempts").notNull().default(0),
    // The answer to an inbound message, kept from the moment it is handled until the channel has
    // sent it, so a channel that is down, or a restart, does not lose it.
    pendingReply: text("pending_reply"),
  },
  (t) => [
    unique("messages_channel_external_id_key").on(t.channel, t.externalId),
    foreignKey({
      name: "messages_conversation_fkey",
      columns: [t.conversationId, t.channel],
      foreignColumns: [conversations.id, conversations.channel],
    }),
    index("messages_conversation_id_idx").on(t.conversationId),
    index("messages_request_id_idx").on(t.requestId),
    index("messages_author_contact_id_idx").on(t.authorContactId),
    // Finds the inbound messages left unhandled, which are few, without reading all messages.
    index("messages_unhandled_idx")
      .on(t.receivedAt)
      .where(sql`${t.direction} = 'INBOUND' and ${t.handledAt} is null`),
    // Finds the answers still to send, which are few.
    index("messages_pending_reply_idx")
      .on(t.receivedAt)
      .where(sql`${t.pendingReply} is not null`),
  ],
);

export const attachments = pgTable(
  "attachments",
  {
    id: id(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    // Location of the stored file. Empty when only the metadata is kept.
    storageRef: text("storage_ref"),
    createdAt: createdAt(),
  },
  (t) => [
    check("attachments_size_positive", sql`${t.sizeBytes} >= 0`),
    index("attachments_message_id_idx").on(t.messageId),
  ],
);

// Files no longer kept, until they are deleted from the folder. Written with what makes them useless, so
// one whose deletion fails, or that a restart leaves there, is tried again by the next purge.
export const filesToDelete = pgTable("files_to_delete", {
  // Name of the file in the folder, as attachments had it.
  storageRef: text("storage_ref").primaryKey(),
  createdAt: createdAt(),
});

// History of each request. Rows are only ever added: a database trigger rejects updates and deletes.
export const events = pgTable(
  "events",
  {
    id: id(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id),
    type: eventType("type").notNull(),
    actorType: actorType("actor_type").notNull(),
    actorContactId: uuid("actor_contact_id").references(() => contacts.id),
    channel: channel("channel"),
    messageId: uuid("message_id").references(() => messages.id),
    // Details of the event: changed values, classification, confidence, reason.
    data: storedJson("data").notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("events_request_id_created_at_idx").on(t.requestId, t.createdAt),
    // The widget and the agent look up the events of a message, such as the request it created.
    index("events_message_id_idx").on(t.messageId),
  ],
);

// A member of the team who signs in to the web interface. The account belongs to a contact, so
// the history names the person who reviewed or changed a request.
export const staffAccounts = pgTable("staff_accounts", {
  contactId: uuid("contact_id")
    .primaryKey()
    .references(() => contacts.id),
  // Argon2id hash with its parameters and salt, never the password itself.
  passwordHash: text("password_hash").notNull(),
  // The browsers that signed in before it are no longer known (see isKnownDevice).
  passwordChangedAt: timestamp("password_changed_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  role: staffRole("role").notNull().default("MEMBER"),
  // A disabled account can no longer sign in, and its sessions stop working.
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// A signed-in session of the web interface. Only a hash of the cookie token is stored, so a copy
// of the database does not let anyone sign in.
export const staffSessions = pgTable(
  "staff_sessions",
  {
    id: id(),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => staffAccounts.contactId),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // Set when the person signs out: the application role cannot delete rows.
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // Last request of the session, so a session left alone ends before its absolute expiry.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("staff_sessions_contact_id_idx").on(t.contactId)],
);

// A link sent by email, with which a person chooses the password of their account: it works once, for
// a short time. Only a hash of its token is stored, like a session.
export const staffLinks = pgTable(
  "staff_links",
  {
    id: id(),
    purpose: staffLinkPurpose("purpose").notNull(),
    // Where the link was sent. A link to an account whose email changed since no longer works.
    email: text("email").notNull(),
    // Of the account to create, for an invitation.
    name: text("name"),
    role: staffRole("role"),
    // Who invited the person: the invitation stops working when they no longer manage the team.
    invitedBy: uuid("invited_by").references(() => staffAccounts.contactId),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // Set when the link is used or withdrawn: the application role cannot delete rows.
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("staff_links_email_idx").on(t.email),
    check("staff_links_email_lowercase", sql`${t.email} = lower(${t.email})`),
  ],
);

// How far the agent has read an IMAP mailbox: the last UID it handed over, valid as long as the
// UIDVALIDITY of the mailbox does not change (RFC 9051). Emails are found by UID, not by the
// \Seen flag, so an email that a person opened in their mail client before the agent is not lost.
export const mailboxCursors = pgTable("mailbox_cursors", {
  // The account and folder, such as imap://agent@example.com@imap.example.com/INBOX.
  mailbox: text("mailbox").primaryKey(),
  // Both are unsigned 32-bit numbers, beyond the range of integer.
  uidValidity: bigint("uid_validity", { mode: "number" }).notNull(),
  lastUid: bigint("last_uid", { mode: "number" }).notNull(),
  updatedAt: updatedAt(),
});

// Until when every message sent to the agent on Slack was received. Slack does not keep the messages for
// a program that is off: at each connection, the server reads what was written since then.
export const slackCursors = pgTable("slack_cursors", {
  // The ID of the workspace, such as T0123456789.
  workspace: text("workspace").primaryKey(),
  receivedUntil: timestamp("received_until", { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
});

// Size of the vectors of the embedding model, qwen3-embedding:0.6b (decision 010).
export const embeddingDimensions = 1024;

// The meaning of a request, to find those about the same problem written in other words. Apart from
// the request: computing it is not a change that the team should see.
export const requestEmbeddings = pgTable("request_embeddings", {
  requestId: uuid("request_id")
    .primaryKey()
    .references(() => requests.id, { onDelete: "cascade" }),
  // Vectors of different models cannot be compared: a search only reads those of its model.
  embeddingModel: text("embedding_model").notNull(),
  // Hash of the text it was computed from: another title or summary asks for another vector.
  textHash: text("text_hash").notNull(),
  embedding: vector("embedding", { dimensions: embeddingDimensions }).notNull(),
  updatedAt: updatedAt(),
});

// The day the service that runs a model in use will stop it, as the service announces it. The server
// asks the service each day, and the web interface tells the administrators.
export const modelEnds = pgTable("model_ends", {
  // CHAT writes and classifies, EMBEDDING turns texts into vectors.
  use: text("use", { enum: ["CHAT", "EMBEDDING"] }).primaryKey(),
  model: text("model").notNull(),
  // Null when the service announced none.
  endsOn: date("ends_on", { mode: "string" }),
  updatedAt: updatedAt(),
});

// A help article of a project. The agent answers support questions from the articles of the
// projects the sender works on, found by meaning with their embedding (decision 010).
export const knowledgeArticles = pgTable(
  "knowledge_articles",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    // Where the article comes from, such as the path of its file: importing it again updates it.
    source: text("source").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    // Vectors of different models cannot be compared: a search only reads those of its model.
    embeddingModel: text("embedding_model").notNull(),
    embedding: vector("embedding", { dimensions: embeddingDimensions }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("knowledge_articles_project_id_source_key").on(t.projectId, t.source),
    index("knowledge_articles_embedding_idx").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

// How the agent reaches Slack and its mailbox, as an administrator set it in the web interface. Without
// a row, the settings of the installation apply. The web interface writes the keys and cannot read them
// back: only the server can.
export const channelSettings = pgTable(
  "channel_settings",
  {
    channel: channel("channel").primaryKey(),
    // What is not secret, such as the address of the mailbox. Sealed with the keys: changing it makes
    // them unreadable, so they can never be sent to another server.
    options: jsonb("options").notNull(),
    // Null when the channel was unplugged, even if the installation has settings for it.
    sealedKeys: text("sealed_keys"),
    // For the web interface, which cannot read the keys.
    hasKeys: boolean("has_keys")
      .generatedAlwaysAs(sql`sealed_keys is not null`)
      .notNull(),
    // What was written before was left to the team, such as while the channel was unplugged. Null when
    // the agent goes on from where it was.
    answersSince: timestamp("answers_since", { withTimezone: true }),
    updatedAt: updatedAt(),
  },
  // The widget has no account to sign in to: see widgetSites.
  (t) => [check("channel_settings_not_widget", sql`${t.channel} <> 'WIDGET'`)],
);

// The sites that show the widget, each one for a project.
export const widgetSites = pgTable(
  "widget_sites",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    // Such as https://portal.example.com.
    origin: text("origin").notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique("widget_sites_project_id_origin_key").on(t.projectId, t.origin)],
);

// The key with which the application of a project tells who is signed in. The server needs the key itself
// to check a signature, so it is sealed and not hashed. The web interface shows it once.
export const widgetKeys = pgTable("widget_keys", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id),
  // Null once cancelled: a key of the installation for this project does not take over.
  sealedKey: text("sealed_key"),
  // For the web interface, which cannot read the keys.
  hasKey: boolean("has_key")
    .generatedAlwaysAs(sql`sealed_key is not null`)
    .notNull(),
  updatedAt: updatedAt(),
});

// What the server last told about each channel, for the web interface, which runs apart.
export const channelStates = pgTable("channel_states", {
  channel: channel("channel").primaryKey(),
  state: text("state", { enum: ["OFF", "CONNECTING", "ON", "PROBLEM"] }).notNull(),
  // Where its settings come from. Null when it has none.
  source: text("source", { enum: ["SITE", "INSTALLATION"] }),
  // What it is connected to, such as the address of the mailbox.
  label: text("label"),
  problem: text("problem", {
    enum: ["KEY_REFUSED", "SECOND_KEY_REFUSED", "UNREACHABLE", "UNREADABLE", "INVALID_SETTINGS"],
  }),
  // Of the settings in use: older than those saved while the server takes them.
  settingsAt: timestamp("settings_at", { withTimezone: true }),
  since: timestamp("since", { withTimezone: true }).notNull(),
  // The server writes it again and again: one that stopped is noticed.
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
});

// The mailbox that sends the links of the accounts, when an administrator changed the one of the
// installation. One row at most.
export const accountMailbox = pgTable(
  "account_mailbox",
  {
    id: integer("id").primaryKey().default(1),
    options: jsonb("options").notNull(),
    // Null when the mailbox of the installation is used again.
    sealedKeys: text("sealed_keys"),
    updatedAt: updatedAt(),
  },
  (t) => [check("account_mailbox_single", sql`${t.id} = 1`)],
);
