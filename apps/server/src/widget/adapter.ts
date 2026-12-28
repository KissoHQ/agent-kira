import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  addressKey,
  type Admission,
  conversationOrigin,
  createRateLimiter,
  type Database,
  readConversation,
  storeInboundMessage,
  storeOutboundMessage,
  canVouchFor,
  worksOnProjectByEmail,
} from "@request-agent/core";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { etag } from "hono/etag";
import { z } from "zod";

import { statusLabels } from "../agent/reply.ts";
import { createInbox, type InboxOptions, type RetryDelays } from "../inbox.ts";
import { createPlaces, maxSmallBytes, type Places, readRate } from "./admission.ts";
import { announcedSize, receiveBody } from "./body.ts";
import { type AcceptedFile, acceptFiles, maxFileBytes, maxFiles } from "./files.ts";
import { type IdentitySecrets, verifyIdentity } from "./identity.ts";
import { widgetScript } from "./script.ts";

export interface WidgetLogger {
  info(message: string): void;
  error(message: string, error: unknown): void;
}

export interface WidgetOptions extends RetryDelays {
  db: Database;
  // Runs the agent on a stored message: handleMessage, bound to the agent and the classifier.
  handle: InboxOptions<unknown>["handle"];
  // Origins of the applications allowed to embed the widget, such as https://portal.example.com. Read at
  // each request, like the secrets: an administrator changes them while the widget runs.
  allowedOrigins: string[];
  // The secret of each project's application, which signs the identity of the person signed in.
  // A project without a secret has only unverified people.
  identitySecrets: IdentitySecrets;
  // Folder where the attached files are written, under random names.
  attachmentsDir: string;
  // Most bytes the files of the folder may take: beyond, new files are refused.
  attachmentsQuotaBytes: number;
  logger: WidgetLogger;
  // Behind a reverse proxy, every request comes from the proxy: the address of the person is the
  // last one the proxy added to X-Forwarded-For. Only set it when such a proxy is in front.
  trustProxy?: boolean;
  now?: () => Date;
  onStop?: InboxOptions<unknown>["onStop"];
}

// The files, and the fields of a form, fit in this size.
export const maxBodyBytes = maxFiles * maxFileBytes + 64 * 1024;

// Sent as the subject of the message, which the classifier reads with the text.
const subjects = {
  QUESTION: "Question",
  BUG: "Signalement d'un bug",
  EVOLUTION: "Demande d'évolution",
} as const;

// Forms send each line break as two characters, and the widget counts one: the limit would refuse a
// message the widget accepted.
const text = z
  .string()
  .transform((value) => value.replaceAll("\r\n", "\n"))
  .pipe(z.string().trim().min(1).max(5000));
// The signature of the application, sent with every message of a person signed in.
const signatureFields = {
  expires: z.coerce.number().int().optional(),
  signature: z.string().optional(),
};
// A secret the browser draws for each message, and sends again with it when the connection was lost
// before the answer: the message is then recognized instead of being received twice.
const messageKey = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .default(() => randomBytes(32).toString("hex"));
const newMessageForm = z.object({
  kind: z.enum(["QUESTION", "BUG", "EVOLUTION"]),
  text,
  id: messageKey,
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  ...signatureFields,
  // Set by the application that embeds the widget: a project with a widget channel.
  project: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/)
    .optional(),
});
const replyForm = z.object({ text, id: messageKey, ...signatureFields });

const scriptPath = "/widget/widget.js";

// The signed identity of the person, also sent apart from the message: it gives them a place among the
// people the applications know before the message is read. It never makes a message verified.
export const identityHeader = "X-Widget-Identity";
const identityFields = z.object({
  email: z.string().trim().toLowerCase(),
  project: z.string().trim().toUpperCase(),
  expires: z.coerce.number().int(),
  signature: z.string(),
});

// A conversation is reached only with its token, which only the browser that opened it holds. It comes in
// a header: an address is written in the logs of the proxies.
export const conversationHeader = "X-Widget-Conversation";
const conversationToken = z.string().regex(/^[\w-]{43}$/);
// The script of the version before kept the token in the address. A page open during the update keeps
// this script until it is loaded again: these routes answer it, and the next version removes them.
const earlierConversation = "/widget/conversations/:token";
const tokenFrom = (c: Context) =>
  conversationToken.safeParse(c.req.header(conversationHeader) ?? c.req.param("token"));
// A conversation without a message for this long is closed to its token, so a token left in a
// browser or copied somewhere stops working. The requests themselves stay, for the team.
export const conversationLifetimeMs = 90 * 24 * 60 * 60 * 1000;
// Once the files seem to fill the quota, the folder is measured again at most this often, so files
// deleted meanwhile, such as by an erasure, give their room back without a restart.
export const quotaRecountIntervalMs = 60 * 1000;

// Kept with each message, so a reply and a message handled again after a restart keep the trust
// and the project of the conversation.
const rawSchema = z.object({
  verified: z.boolean(),
  project: z.string().nullable(),
  // Whether the team linked the person to the project. Absent from the messages of the version before,
  // which verified nobody else.
  isKnown: z.boolean().optional(),
});
type WidgetRaw = z.infer<typeof rawSchema>;

// What the agent needs of a stored message to handle it and to answer it.
interface WidgetMessage extends WidgetRaw {
  externalId: string;
  conversation: string;
}

// Only a hash of the token is stored, so a copy of the database does not open the conversations.
const externalIdOf = (token: string) => createHash("sha256").update(token).digest("hex");
// The token of the conversation a first message opens, the same when the message is sent again. Only
// the browser that drew the key of the message can know it: the key itself is never stored.
const tokenOf = (key: string) =>
  createHash("sha256").update(`conversation:${key}`).digest("base64url");
const messageIdOf = (conversation: string, key: string) =>
  createHash("sha256").update(`${conversation}:${key}`).digest("hex");

const invalidMessage = "Le message est incomplet, ou un fichier n'est pas accepté.";

// What the Node.js server of Hono gives each request: the socket it arrived on.
type Env = { Bindings: { incoming?: { socket: { remoteAddress?: string } } } };

const tooLarge = "Les fichiers sont trop volumineux : 3 fichiers de 5 Mo au plus.";

const busy = "Le service reçoit beaucoup de demandes. Merci de réessayer plus tard.";

// The place of a waiting message. The sender is null for a message left by the last run.
interface Place {
  among: Places;
  sender: string | null;
}

// Bytes taken by the files already in the folder, or 0 before the first file.
async function folderSize(folder: string): Promise<number> {
  const names = await unlessGone(readdir(folder), []);
  const sizes = await Promise.all(
    names.map(async (name) => (await unlessGone(stat(join(folder, name)), { size: 0 })).size),
  );
  return sizes.reduce((total, size) => total + size, 0);
}

// The folder does not exist before the first file, and the purge may delete one meanwhile.
async function unlessGone<Found, Gone>(
  reading: Promise<Found>,
  ifGone: Gone,
): Promise<Found | Gone> {
  try {
    return await reading;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return ifGone;
    }
    throw error;
  }
}

function fail(c: Context<Env>, status: 400 | 404 | 408 | 413 | 429 | 500 | 503, error: string) {
  return c.json({ error }, status);
}

function tooMany(c: Context<Env>, admission: Admission & { allowed: false }, error: string) {
  c.header("Retry-After", String(Math.ceil(admission.retryAfterMs / 1000)));
  return fail(c, 429, error);
}

// The client a request comes from, as the limits count it: its address, or its IPv6 network.
function clientAddress(c: Context<Env>, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (forwarded !== undefined && forwarded !== "") {
      return addressKey(forwarded);
    }
  }
  return addressKey(c.env?.incoming?.socket.remoteAddress ?? "unknown");
}

// The values of a form field that may be repeated, such as files.
function all(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

// The widget channel: an HTTP API for the script embedded in the applications. A message is stored,
// then handled by the agent in their turn (see inbox.ts), and the answer is read with the conversation.
export async function createWidgetApp(options: WidgetOptions) {
  const { db, logger } = options;
  const now = options.now ?? (() => new Date());
  const trustProxy = options.trustProxy ?? false;
  const readLimiter = createRateLimiter(readRate);
  const known = createPlaces();
  const vouchedFor = createPlaces();
  const strangers = createPlaces();
  const isOver = (lastMessageAt: Date) =>
    now().getTime() - lastMessageAt.getTime() >= conversationLifetimeMs;
  let storedBytes = await folderSize(options.attachmentsDir);
  // Room reserved by files being written, counted until they are stored or removed.
  let reservedBytes = 0;
  let measuredAt = now().getTime();

  // A person is verified only by a valid signature of the application of the project, for someone
  // who works on that project or whom the team did not add: an email typed in the widget proves
  // nothing, and an application cannot vouch for the people of another client.
  async function isVerified(person: {
    email: string;
    project: string | null;
    expires: number | undefined;
    signature: string | undefined;
  }): Promise<boolean> {
    const { email, project, expires, signature } = person;
    if (project === null || expires === undefined || signature === undefined) {
      return false;
    }
    if (!verifyIdentity(options.identitySecrets, { email, project, expires, signature }, now())) {
      return false;
    }
    return canVouchFor(db, email, project);
  }

  // What is kept with a message. Only the people the team knows escape the limits of the strangers.
  async function rawOf(verified: boolean, project: string | null, email: string) {
    const isKnown =
      verified && project !== null && (await worksOnProjectByEmail(db, email, project));
    return { verified, project, isKnown };
  }

  // The place each waiting message holds.
  const held = new Map<string, Place>();

  const inbox = createInbox<WidgetMessage>({
    ...options,
    channel: "WIDGET",
    read: ({ raw, externalId, conversationExternalId: conversation }) => {
      const { success, data } = rawSchema.safeParse(raw);
      return success ? { ...data, externalId, conversation } : undefined;
    },
    // Decided when the message arrived.
    identify: ({ verified, isKnown = verified }) =>
      Promise.resolve({ trust: verified ? "VERIFIED" : "UNVERIFIED", isKnown }),
    channelAddress: ({ project }) => project,
    // Writes the answer into the conversation, where the widget reads it.
    answer: ({ message, reply }) => {
      // The same at each attempt, so an answer is never written twice.
      const externalId = randomUUID();
      return Promise.resolve({
        send: async () => {
          await storeOutboundMessage(db, {
            channel: "WIDGET",
            conversationExternalId: message.conversation,
            externalId,
            sender: "agent",
            bodyText: reply,
            raw: {},
            sentAt: now(),
            inReplyTo: message.externalId,
          });
          return undefined;
        },
      });
    },
    // An email typed by a stranger proves nothing. Unknown for a message left by a restart.
    networkAddress: (messageId) => held.get(messageId)?.sender ?? undefined,
    // Gives back the place of the message among the waiting ones.
    onHandled: (messageId) => {
      const place = held.get(messageId);
      if (place !== undefined) {
        held.delete(messageId);
        place.among.waiting.release(place.sender);
      }
    },
  });

  // Messages left unhandled by a restart wait too. They count among those of strangers, so a person
  // the applications know is let in.
  async function countResumed(): Promise<void> {
    // One received meanwhile already has its place.
    const messageIds = (await inbox.resumed).filter((messageId) => !held.has(messageId));
    strangers.waiting.add(messageIds.length);
    for (const messageId of messageIds) {
      held.set(messageId, { among: strangers, sender: null });
    }
  }
  void countResumed();

  async function saveFiles(files: AcceptedFile[]) {
    if (files.length > 0) {
      await mkdir(options.attachmentsDir, { recursive: true });
    }
    const saved = files.map((file) => ({
      filename: file.filename,
      contentType: file.contentType,
      sizeBytes: file.bytes.length,
      storageRef: randomUUID(),
    }));
    const writes = await Promise.allSettled(
      files.map((file, index) =>
        writeFile(join(options.attachmentsDir, saved[index]?.storageRef ?? ""), file.bytes, {
          flag: "wx",
        }),
      ),
    );
    const failed = writes.find((write) => write.status === "rejected");
    if (failed !== undefined) {
      await removeFiles(saved.map((file) => file.storageRef));
      throw failed.reason;
    }
    return saved;
  }

  // Removes the files of a message that could not be stored, so they take no room.
  async function removeFiles(storageRefs: string[]) {
    const removals = await Promise.allSettled(
      storageRefs.map((ref) => rm(join(options.attachmentsDir, ref), { force: true })),
    );
    for (const removal of removals) {
      if (removal.status === "rejected") {
        logger.error("A file of a message not stored could not be removed", removal.reason);
      }
    }
  }

  // Writes the files, then stores the message with them. The files are removed if the message
  // cannot be stored.
  async function storeWithFiles(
    conversation: string,
    externalId: string,
    message: { text: string; subject: string | null; sender: string; raw: WidgetRaw },
    files: AcceptedFile[],
  ) {
    const attachments = await saveFiles(files);
    const removeSaved = () => removeFiles(attachments.map((file) => file.storageRef));
    try {
      const stored = await storeInboundMessage(db, {
        channel: "WIDGET",
        conversationExternalId: conversation,
        externalId,
        sender: message.sender,
        subject: message.subject,
        bodyText: message.text,
        raw: message.raw,
        sentAt: now(),
        attachments,
      });
      if (!stored.isNew) {
        // Sent again: the files of the first time are kept.
        await removeSaved();
      }
      return stored;
    } catch (error) {
      await removeSaved();
      throw error;
    }
  }

  // Reserves room for the files before they are written, so messages received at the same time
  // cannot together pass the quota. False when there is not enough room left, even once the folder
  // is measured again.
  async function reserveRoom(bytes: number): Promise<boolean> {
    if (bytes === 0) {
      return true;
    }
    const fits = () => storedBytes + reservedBytes + bytes <= options.attachmentsQuotaBytes;
    if (!fits() && now().getTime() - measuredAt >= quotaRecountIntervalMs) {
      measuredAt = now().getTime();
      storedBytes = await folderSize(options.attachmentsDir);
    }
    if (!fits()) {
      return false;
    }
    reservedBytes += bytes;
    return true;
  }

  // A message that will be stored and handled: the place it took among the waiting ones is given
  // back if it ends up not stored.
  interface Ticket {
    place: Place;
    queued: boolean;
  }

  // Stores a message of the person and queues it for the agent, which takes minutes on a CPU.
  async function receive(
    c: Context<Env>,
    ticket: Ticket,
    token: string,
    key: string,
    message: { text: string; subject: string | null; sender: string; raw: WidgetRaw },
    files: AcceptedFile[],
  ) {
    const bytes = files.reduce((total, file) => total + file.bytes.length, 0);
    if (!(await reserveRoom(bytes))) {
      logger.error(
        "A file was refused",
        new Error(
          `The attachments folder reached its quota of ${options.attachmentsQuotaBytes} bytes`,
        ),
      );
      return fail(
        c,
        503,
        "Les fichiers ne peuvent pas être reçus pour le moment. Envoyez votre message sans fichier.",
      );
    }
    const conversation = externalIdOf(token);
    const externalId = messageIdOf(conversation, key);
    let stored: Awaited<ReturnType<typeof storeInboundMessage>>;
    try {
      stored = await storeWithFiles(conversation, externalId, message, files);
      storedBytes += stored.isNew ? bytes : 0;
    } finally {
      reservedBytes -= bytes;
    }
    if (!stored.isNew) {
      return c.json({ conversation: token }, 202);
    }
    held.set(stored.messageId, ticket.place);
    inbox.accept(stored.messageId, message.sender);
    ticket.queued = true;
    return c.json({ conversation: token }, 202);
  }

  // Where a message waits: a person an application vouches for is counted by their email, since a
  // whole company can share one address, and anyone else by their address. Those the team does not know
  // are counted apart: accounts made on an open site cannot take the places of its real clients.
  async function placeFor(c: Context<Env>): Promise<Place & { sender: string }> {
    const fields = Object.fromEntries(new URLSearchParams(c.req.header(identityHeader) ?? ""));
    const { success, data } = identityFields.safeParse(fields);
    if (!success || !(await isVerified(data))) {
      return { among: strangers, sender: clientAddress(c, trustProxy) };
    }
    const isKnown = await worksOnProjectByEmail(db, data.email, data.project);
    return { among: isKnown ? known : vouchedFor, sender: data.email };
  }

  // Lets a new message in when it is not too large, its sender has not written too much, a place is
  // free among the waiting messages, and few files are being received. The body is read only after.
  async function admit(
    c: Context<Env>,
    receiveMessage: (ticket: Ticket) => Promise<Response>,
  ): Promise<Response> {
    const size = announcedSize(c.req.raw.headers);
    if (size !== undefined && size > maxBodyBytes) {
      return fail(c, 413, tooLarge);
    }
    const place = await placeFor(c);
    const { among, sender } = place;
    const rate = among.rate.take(sender);
    if (!rate.allowed) {
      return tooMany(
        c,
        rate,
        "Vous avez envoyé beaucoup de messages. Merci de réessayer plus tard.",
      );
    }
    const refusal = among.waiting.take(sender);
    if (refusal === "QUEUE_FULL") {
      return fail(c, 503, busy);
    }
    if (refusal === "TOO_MANY_FOR_SENDER") {
      return fail(
        c,
        429,
        "Vos messages précédents sont en cours de traitement. Merci d'attendre leur réponse.",
      );
    }
    const ticket: Ticket = { place, queued: false };
    try {
      if (size !== undefined && size <= maxSmallBytes) {
        return await receiveMessage(ticket);
      }
      const received = await among.uploads.run(() => receiveMessage(ticket));
      return received === undefined ? fail(c, 503, busy) : received.value;
    } finally {
      if (!ticket.queued) {
        among.waiting.release(sender);
      }
    }
  }

  // The fields of the form, or the answer to a form that could not be received.
  async function readForm(c: Context<Env>): Promise<Record<string, unknown> | Response> {
    const body = await receiveBody(c.req.raw, maxBodyBytes);
    if (body === "TOO_LARGE") {
      return fail(c, 413, tooLarge);
    }
    if (body === "TOO_SLOW" || body === "CUT") {
      return fail(
        c,
        408,
        "L'envoi est trop lent ou a été interrompu. Réessayez, sans fichier ou avec un fichier plus petit.",
      );
    }
    c.req.raw = new Request(c.req.url, { method: "POST", headers: c.req.raw.headers, body });
    // Not a form at all.
    return c.req.parseBody({ all: true }).catch(() => fail(c, 400, invalidMessage));
  }

  const app = new Hono<Env>();
  // An unexpected failure, such as the database lost, goes to the log of the server, and the person
  // gets a message they can understand, without any detail of the failure.
  app.onError((error, c) => {
    logger.error("A widget request failed", error);
    return fail(c, 500, "Votre message n'a pas pu être reçu. Merci de réessayer plus tard.");
  });
  app.use(
    "/widget/*",
    cors({
      origin: (origin) => (options.allowedOrigins.includes(origin) ? origin : null),
      allowMethods: ["GET", "POST"],
      maxAge: 600,
    }),
  );

  // The conversations are private: no browser or proxy keeps them. A browser keeps the script, and asks
  // each time whether it changed, so it always speaks with this version of the server.
  app.use("/widget/*", async (c, next) => {
    await next();
    c.header("Cache-Control", c.req.path === scriptPath ? "no-cache" : "no-store");
  });

  app.get(scriptPath, etag(), (c) =>
    c.body(widgetScript, 200, { "Content-Type": "text/javascript; charset=utf-8" }),
  );

  app.post("/widget/messages", (c) => admit(c, (ticket) => receiveNew(c, ticket)));

  async function receiveNew(c: Context<Env>, ticket: Ticket): Promise<Response> {
    const body = await readForm(c);
    if (body instanceof Response) {
      return body;
    }
    const form = newMessageForm.safeParse(body);
    const files = await acceptFiles(all(body.files));
    if (!form.success || files === undefined) {
      return fail(c, 400, invalidMessage);
    }
    const { email, expires, signature } = form.data;
    const project = form.data.project ?? null;
    const verified = await isVerified({ email, project, expires, signature });
    return receive(
      c,
      ticket,
      tokenOf(form.data.id),
      form.data.id,
      {
        text: form.data.text,
        subject: subjects[form.data.kind],
        sender: email,
        raw: await rawOf(verified, project, email),
      },
      files,
    );
  }

  app.on("POST", ["/widget/conversation/messages", `${earlierConversation}/messages`], (c) =>
    admit(c, (ticket) => receiveReply(c, ticket)),
  );

  async function receiveReply(c: Context<Env>, ticket: Ticket): Promise<Response> {
    const token = tokenFrom(c);
    const origin = token.success
      ? await conversationOrigin(db, "WIDGET", externalIdOf(token.data))
      : undefined;
    const raw = rawSchema.safeParse(origin?.raw);
    if (!token.success || origin === undefined || !raw.success || isOver(origin.lastMessageAt)) {
      return fail(c, 404, "Cette conversation est introuvable.");
    }
    const body = await readForm(c);
    if (body instanceof Response) {
      return body;
    }
    const form = replyForm.safeParse(body);
    const files = await acceptFiles(all(body.files));
    if (!form.success || files === undefined) {
      return fail(c, 400, invalidMessage);
    }
    // A reply keeps the person and the project of the first message of the conversation. It is
    // verified only when that message was, and the reply is signed again for the same person: a
    // token found on a shared computer does not let someone else write in their name.
    const verified =
      raw.data.verified &&
      (await isVerified({
        email: origin.sender,
        project: raw.data.project,
        expires: form.data.expires,
        signature: form.data.signature,
      }));
    return receive(
      c,
      ticket,
      token.data,
      form.data.id,
      {
        text: form.data.text,
        subject: null,
        sender: origin.sender,
        raw: await rawOf(verified, raw.data.project, origin.sender),
      },
      files,
    );
  }

  app.on("GET", ["/widget/conversation", earlierConversation], async (c) => {
    const rate = readLimiter.take(clientAddress(c, trustProxy));
    if (!rate.allowed) {
      return tooMany(c, rate, busy);
    }
    const token = tokenFrom(c);
    const thread = token.success
      ? await readConversation(db, "WIDGET", externalIdOf(token.data))
      : undefined;
    const lastMessage = thread?.messages.at(-1);
    if (thread === undefined || lastMessage === undefined || isOver(new Date(lastMessage.sentAt))) {
      return fail(c, 404, "Cette conversation est introuvable.");
    }
    return c.json({
      ...thread,
      requests: thread.requests.map((request) => ({
        reference: request.reference,
        title: request.title,
        status: statusLabels[request.status],
        // The code of the status, from which the widget shows a short label and a color.
        statusCode: request.status,
      })),
    });
  });

  return { app, idle: () => inbox.idle() };
}
