import { isAbsolute } from "node:path";

import {
  agentPassword,
  type ChatModel,
  loadChatModel,
  loadClassifierEnv,
  loadEmbeddingModel,
  loadSealer,
  loadServerDatabaseEnv,
  originOnly,
  parseEnv,
  timeoutSeconds,
  timeZone,
} from "@request-agent/core";
import { z } from "zod";

const port = z.coerce.number().int().min(1).max(65_535);

const envSchema = z.object({
  // Level of the logs of the server: info by default, so the start of each channel is shown.
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  // Address and port of /health and /ready. Only this machine, or its own container, by default:
  // they are read by the orchestrator, not published.
  SERVER_HOST: z.string().min(1).default("127.0.0.1"),
  SERVER_PORT: port.default(4111),
});

// The agent runs in its own process: the server calls it there, with its password.
const agentEnvSchema = z.object({
  AGENT_URL: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:4120"),
  AGENT_PASSWORD: agentPassword,
});

// Longest waits for the model. Their right values depend on the machine that runs Ollama, so they
// are measured there with `pnpm eval:agent`, as docs/agent.md describes. The defaults were
// measured on the CPU of a development machine.
const handlingLimitsEnvSchema = z.object({
  // One call that classifies a message or judges a duplicate.
  CLASSIFICATION_TIMEOUT_SECONDS: timeoutSeconds(300),
  // The whole run of the agent on one message, all its model calls, tools and rewrite included. A
  // run cut by it loses the answer of the model: code answers and files the message for a person.
  // So it must let the longest run allowed by the step limit end.
  AGENT_TIMEOUT_SECONDS: timeoutSeconds(2000),
  // One call that turns texts into vectors, to compare requests by meaning.
  EMBEDDING_TIMEOUT_SECONDS: timeoutSeconds(60),
  // The setting of the web interface: the agent and the team have the same day.
  WEB_TIME_ZONE: timeZone,
});

export interface HandlingLimits {
  classificationTimeoutMs: number;
  agentTimeoutMs: number;
  embeddingTimeoutMs: number;
  timeZone: string;
}

const optionalToken = (prefix: string) =>
  z.string().startsWith(prefix, `Must start with ${prefix}`).optional();

// Slack is optional: without its two tokens, the server runs without it. With only one of them,
// the configuration is a mistake.
const slackEnvSchema = z
  .object({
    SLACK_BOT_TOKEN: optionalToken("xoxb-"),
    SLACK_APP_TOKEN: optionalToken("xapp-"),
  })
  .refine((env) => (env.SLACK_BOT_TOKEN === undefined) === (env.SLACK_APP_TOKEN === undefined), {
    message: "SLACK_BOT_TOKEN and SLACK_APP_TOKEN must be set together",
  });

const localHosts = new Set(["127.0.0.1", "localhost", "::1"]);

// Email is optional, like Slack: without an IMAP server, the server runs without it.
const emailEnvSchema = z
  .object({
    EMAIL_USER: z.string().min(1),
    EMAIL_PASSWORD: z.string().min(1),
    EMAIL_ADDRESS: z.email(),
    EMAIL_IMAP_HOST: z.string().min(1),
    EMAIL_IMAP_PORT: port,
    EMAIL_SMTP_HOST: z.string().min(1),
    EMAIL_SMTP_PORT: port,
    EMAIL_SECURE: z.stringbool().default(true),
    // Compared with the name of the server alone: with anything else, nobody would be verified.
    EMAIL_TRUSTED_AUTHSERV_ID: z
      .string()
      .regex(/^[^\s;()"\\=]+$/, "must be the name of the server alone, such as mx.google.com")
      .optional(),
    EMAIL_TRUST_LOCAL_SENDERS: z.stringbool().default(false),
  })
  .refine((env) => !env.EMAIL_TRUST_LOCAL_SENDERS || localHosts.has(env.EMAIL_IMAP_HOST), {
    message: "EMAIL_TRUST_LOCAL_SENDERS is only allowed with a mailbox on this machine",
    path: ["EMAIL_TRUST_LOCAL_SENDERS"],
  })
  // Without TLS from the start, the password and the emails cross the network in clear, and the
  // clients go on in clear if someone in between removes the offer of STARTTLS. Only the local
  // mail server of the tests, on this machine, may do without it.
  .refine(
    (env) =>
      env.EMAIL_SECURE ||
      (localHosts.has(env.EMAIL_IMAP_HOST) && localHosts.has(env.EMAIL_SMTP_HOST)),
    {
      message:
        "EMAIL_SECURE=false is only allowed with mail servers on this machine: use the TLS ports, such as 993 and 465",
      path: ["EMAIL_SECURE"],
    },
  );

const projectKey = /^[A-Z][A-Z0-9]{1,9}$/;
const minSecretLength = 32;

// "PORTAL=secret,SHOP=other-secret" as a map from project key to secret.
function parseIdentitySecrets(
  value: string,
  context: z.RefinementCtx,
): ReadonlyMap<string, string> {
  const secrets = new Map<string, string>();
  for (const entry of value.split(",").filter((item) => item.trim() !== "")) {
    const separator = entry.indexOf("=");
    const key = entry.slice(0, Math.max(separator, 0)).trim().toUpperCase();
    const secret = entry.slice(separator + 1).trim();
    if (separator < 0 || !projectKey.test(key)) {
      context.addIssue({ code: "custom", message: "Each entry must be PROJECT=secret" });
    } else if (secret.length < minSecretLength) {
      context.addIssue({ code: "custom", message: `The secret of ${key} is too short` });
    } else if (secrets.has(key)) {
      context.addIssue({ code: "custom", message: `${key} is given twice` });
    } else {
      secrets.set(key, secret);
    }
  }
  return secrets;
}

// The widget is optional, like Slack and email: without the origins of the applications that
// embed it, the server runs without it.
const widgetEnvSchema = z.object({
  WIDGET_ALLOWED_ORIGINS: z
    .string()
    .transform((value) => value.split(",").map((item) => item.trim()))
    .pipe(z.array(originOnly).min(1)),
  // One secret per project, shared with the application of that project only, which signs the
  // identity of the person signed in: "PORTAL=secret,SHOP=other-secret". Optional: without it,
  // every person who writes through the widget is unverified.
  WIDGET_IDENTITY_SECRETS: z.string().default("").transform(parseIdentitySecrets),
  ATTACHMENTS_DIR: z.string().refine(isAbsolute, { message: "Must be an absolute path" }),
  // The widget listens on its own port, so it sees the address of each person and reads no request
  // body before its own limits. Only this machine by default: a reverse proxy
  // serves it over HTTPS, and a container sets the address to 0.0.0.0.
  WIDGET_HOST: z.string().min(1).default("127.0.0.1"),
  WIDGET_PORT: port.default(4113),
  // Set to true only behind a reverse proxy that adds the address of the person to X-Forwarded-For,
  // so the limits of the widget count people and not the proxy.
  WIDGET_TRUST_PROXY: z.stringbool().default(false),
  // Most space the attached files may take, in megabytes: beyond, new files are refused.
  WIDGET_ATTACHMENTS_QUOTA_MB: z.coerce.number().int().min(1).default(2048),
});

// The chat model is checked with the rest, so the server refuses to start without it.
export type Env = z.infer<typeof envSchema> & { chatModel: ChatModel };
export type AgentEnv = z.infer<typeof agentEnvSchema>;
export type WidgetEnv = z.infer<typeof widgetEnvSchema>;
export type EmailEnv = z.infer<typeof emailEnvSchema>;
export interface SlackTokens {
  botToken: string;
  appToken: string;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return { ...parseEnv(envSchema, source), chatModel: loadChatModel(source) };
}

export function loadHandlingLimits(source: NodeJS.ProcessEnv = process.env): HandlingLimits {
  const env = parseEnv(handlingLimitsEnvSchema, source);
  return {
    classificationTimeoutMs: env.CLASSIFICATION_TIMEOUT_SECONDS * 1000,
    agentTimeoutMs: env.AGENT_TIMEOUT_SECONDS * 1000,
    timeZone: env.WEB_TIME_ZONE,
    embeddingTimeoutMs: env.EMBEDDING_TIMEOUT_SECONDS * 1000,
  };
}

export function loadAgentEnv(source: NodeJS.ProcessEnv = process.env): AgentEnv {
  return parseEnv(agentEnvSchema, source);
}

// The Slack tokens, or undefined when Slack is not configured.
export function loadSlackTokens(source: NodeJS.ProcessEnv = process.env): SlackTokens | undefined {
  const env = parseEnv(slackEnvSchema, source);
  if (env.SLACK_BOT_TOKEN === undefined || env.SLACK_APP_TOKEN === undefined) {
    return undefined;
  }
  return { botToken: env.SLACK_BOT_TOKEN, appToken: env.SLACK_APP_TOKEN };
}

// A channel is off when none of its settings is given. Some without the one that turns it on are a
// mistake, such as a misspelled name: the server would run without a channel the team counts on.
function isChannelOn(source: NodeJS.ProcessEnv, needed: string, others: string[]): boolean {
  const given = others.filter((name) => source[name]);
  if (!source[needed] && given.length > 0) {
    throw new Error(
      `Invalid environment configuration:\n${needed} is missing, while ${given.join(", ")} ${given.length > 1 ? "are" : "is"} set: set it, or remove the others`,
    );
  }
  return Boolean(source[needed]);
}

// The mailbox settings, or undefined when email is not configured.
export function loadEmailEnv(source: NodeJS.ProcessEnv = process.env): EmailEnv | undefined {
  if (!isChannelOn(source, "EMAIL_IMAP_HOST", Object.keys(emailEnvSchema.shape))) {
    return undefined;
  }
  return parseEnv(emailEnvSchema, source);
}

// The widget settings, or undefined when the widget is not configured.
export function loadWidgetEnv(source: NodeJS.ProcessEnv = process.env): WidgetEnv | undefined {
  if (!isChannelOn(source, "WIDGET_ALLOWED_ORIGINS", ["WIDGET_IDENTITY_SECRETS"])) {
    return undefined;
  }
  return parseEnv(widgetEnvSchema, source);
}

// The widget settings but for its sites, which can also come from the web interface.
const widgetRunSchema = widgetEnvSchema.omit({ WIDGET_ALLOWED_ORIGINS: true });
const optionalWidgetRunSchema = widgetRunSchema.partial({ ATTACHMENTS_DIR: true });

// A mistake is told when the server starts, not on the day an administrator adds the first site.
const checkWidgetRun = (source: NodeJS.ProcessEnv) => parseEnv(optionalWidgetRunSchema, source);

// The widget settings with the sites and the keys that an administrator gave in the web interface, added
// to those of the installation: adding the first site there must not take away the ones already set. A key
// replaced there never counts again, even once the new one is cancelled or cannot be read. Undefined
// without any site.
export function widgetEnvWith(
  saved: { origins: string[]; keys: ReadonlyMap<string, string>; replaced: string[] },
  source: NodeJS.ProcessEnv = process.env,
): WidgetEnv | undefined {
  const installed = loadWidgetEnv(source);
  const origins = [...new Set([...(installed?.WIDGET_ALLOWED_ORIGINS ?? []), ...saved.origins])];
  if (origins.length === 0) {
    return undefined;
  }
  const env = installed ?? parseEnv(widgetRunSchema, source);
  const installedKeys = [...env.WIDGET_IDENTITY_SECRETS].filter(
    ([project]) => !saved.replaced.includes(project),
  );
  return {
    ...env,
    WIDGET_ALLOWED_ORIGINS: origins,
    WIDGET_IDENTITY_SECRETS: new Map([...installedKeys, ...saved.keys]),
  };
}

const everySetting = [
  loadEnv,
  loadAgentEnv,
  loadHandlingLimits,
  loadServerDatabaseEnv,
  loadClassifierEnv,
  loadEmbeddingModel,
  loadSlackTokens,
  loadEmailEnv,
  loadWidgetEnv,
  checkWidgetRun,
  loadSealer,
];

// What is wrong in the settings, those of the channels included. Such a mistake never mends itself: a
// server that started without one of its channels would lose messages while it looks well.
export function settingsProblems(source: NodeJS.ProcessEnv = process.env): string[] {
  const problems = everySetting.flatMap((load) => {
    try {
      load(source);
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  });
  return [...new Set(problems)];
}
