import { z } from "zod";

// The largest number the database holds for a size, about 2 GB. Slack takes files of 1 GB at most.
const maxSizeBytes = 2_147_483_647;

// A file, described only. Slack gives no name for one it does not share with the application.
const slackFileSchema = z.object({
  name: z.string().min(1).nullish(),
  mimetype: z.string().nullish(),
  size: z.number().int().min(0).max(maxSizeBytes).nullish().catch(null),
});

// The fields the adapter reads from a Slack event. Others are kept in the raw payload only.
const slackEventSchema = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  bot_id: z.string().optional(),
  user: z.string().optional(),
  user_team: z.string().optional(),
  team: z.string().optional(),
  text: z.string().optional(),
  ts: z.string(),
  thread_ts: z.string().optional(),
  channel: z.string(),
  channel_type: z.string().optional(),
  files: z.array(slackFileSchema).catch([]).default([]),
  // Added by this server to a message read again whose team proves nothing (see catch-up.ts).
  is_team_unproved: z.boolean().optional(),
});

export interface SlackMessage {
  channel: string;
  ts: string;
  // The thread the message belongs to: its parent, or the message itself when it starts one.
  threadTs: string;
  user: string;
  text: string;
  // The files stay in Slack, where the team opens them.
  files: { filename: string; contentType: string; sizeBytes: number }[];
  // A mention or a direct message is addressed to the agent. Any other message is only handled
  // when it continues a thread the agent already follows.
  addressedToAgent: boolean;
  // False for a sender of another organization, such as in a Slack Connect channel.
  sameTeam: boolean;
}

// Subtypes of messages that a person wrote: with a file, or a reply of a thread also sent to the
// channel. Every other subtype is an edit, a deletion or a message of the system.
const personSubtypes = new Set(["file_share", "thread_broadcast"]);

// Slack sends these characters as codes, as it keeps them for its own marks (Slack, "Escaping text").
const escapedCharacters: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&" };

// Slack writes a link as <address|its text>, a channel as <#C123|its name>, and @here as <!here>.
function readableMark(_mark: string, kind: string, target: string, label?: string): string {
  if (kind === "#") {
    return `#${label || target}`;
  }
  if (kind === "!") {
    return label || `@${target.split("^")[0]}`;
  }
  const address = target.replace(/^(?:mailto|tel):/, "");
  return label === undefined || label === address ? address : `${label} (${address})`;
}

// The text as its sender wrote it: a line that quotes someone else starts with ">". Without the mention
// of the agent, the classifier reads the request, not the bot name.
function writtenText(text: string, botUserId: string): string {
  return text
    .replaceAll(`<@${botUserId}>`, "")
    .replaceAll(/<([#!]|(?=(?:https?|mailto|tel):))([^<>|]+)(?:\|([^<>]*))?>/g, readableMark)
    .replaceAll(/&(?:lt|gt|amp);/g, (code) => escapedCharacters[code] ?? code)
    .trim();
}

// Reads a Slack event into a message for the agent, or undefined when the agent must ignore it:
// messages from bots including the agent itself, edits, deletions and other system messages.
// A sender is of the same organization only when Slack says so: an event without a team, which no
// real message lacks, is treated as coming from another organization.
export function parseSlackEvent(
  payload: unknown,
  context: { botUserId: string; teamId: string },
): SlackMessage | undefined {
  const parsed = slackEventSchema.safeParse(payload);
  if (!parsed.success) {
    return undefined;
  }
  const event = parsed.data;
  const isMessage = event.type === "message" || event.type === "app_mention";
  const fromPerson = event.subtype === undefined || personSubtypes.has(event.subtype);
  if (!isMessage || !fromPerson || event.bot_id !== undefined) {
    return undefined;
  }
  if (event.user === undefined || event.user === context.botUserId) {
    return undefined;
  }
  const namesAgent = (text = "") => text.includes(`<@${context.botUserId}>`);
  const files = event.files.map((file) => ({
    filename: file.name ?? "fichier sans nom",
    contentType: file.mimetype ?? "application/octet-stream",
    sizeBytes: file.size ?? 0,
  }));
  // A screenshot sent alone is a message too: the agent then asks what it is about. The name of a file
  // is not a sentence of its sender: it is quoted, as the words of someone else.
  const names = files.map(({ filename }) => `> ${filename.replaceAll(/\s+/g, " ")}`);
  const text =
    writtenText(event.text ?? "", context.botUserId) ||
    (names.length === 0 ? "" : ["[Fichier envoyé sans texte]", ...names].join("\n"));
  if (text === "") {
    return undefined;
  }
  return {
    channel: event.channel,
    ts: event.ts,
    threadTs: event.thread_ts ?? event.ts,
    user: event.user,
    text,
    files,
    // Slack sends a mention twice, as a mention and as a message of the channel: either one is enough.
    addressedToAgent:
      event.type === "app_mention" || event.channel_type === "im" || namesAgent(event.text),
    // Slack documents the team of the sender for an event only: in a shared channel, that of a message
    // read again proves nothing.
    sameTeam: event.is_team_unproved !== true && (event.user_team ?? event.team) === context.teamId,
  };
}
