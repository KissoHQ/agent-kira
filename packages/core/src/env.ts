import { z } from "zod";

import type { ModelProvider } from "./classification/model.ts";
import { defaultOpenAIBaseUrl } from "./classification/openai.ts";

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/ });

// Database role of the web interface and the commands of the team, created by the migrations with
// restricted rights.
export const appRole = "request_agent_app";
// Database role of the agent server, which reads messages from outside: it has fewer rights still,
// and none on the accounts of the team.
export const serverRole = "request_agent_server";

const roleUrl = (role: string) =>
  postgresUrl.refine(
    (value) => {
      const url = new URL(value);
      return url.username === role && url.password !== "";
    },
    { message: `Must connect as the ${role} role, with a password` },
  );

const databaseEnvSchema = z.object({ DATABASE_URL: postgresUrl });
const appDatabaseEnvSchema = z.object({ APP_DATABASE_URL: roleUrl(appRole) });
const serverDatabaseEnvSchema = z.object({ SERVER_DATABASE_URL: roleUrl(serverRole) });
const testDatabaseEnvSchema = z.object({ TEST_DATABASE_URL: postgresUrl });

// Below this confidence, a classified request waits for a human review. Measured on the evaluation
// messages with the model of each: those of OpenAI are surer of themselves, right or wrong. See
// docs/agent.md.
const defaultReviewThresholds: Record<ModelProvider, number> = { ollama: 0.8, openai: 0.99 };

// The documented API of Ollama is under /api: a base URL without it answers 404 to every call.
// Written with a "/" at the end, it is the same address: the calls add theirs.
export const ollamaBaseUrl = z
  .url()
  .refine((value) => /\/api\/?$/.test(value), {
    message: "Must end with /api, such as http://127.0.0.1:11434/api",
  })
  .transform((value) => value.replace(/\/$/, ""));
// Optional bearer token, for an Ollama reached through an authenticating proxy.
export const ollamaApiKey = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().min(1).optional(),
);

// Node.js runs a longer timer after 1 ms instead, which would cut every call at once.
const maxTimerSeconds = Math.floor(2_147_483_647 / 1000);

// A wait in whole seconds. An empty value in .env means the default.
export const timeoutSeconds = (defaultSeconds: number) =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(maxTimerSeconds).default(defaultSeconds),
  );

const minAgentPasswordLength = 32;

// Password that the server gives to call the agent, which runs in its own process. Only the two of
// them know it.
export const agentPassword = z
  .string()
  .min(minAgentPasswordLength, `Must have at least ${minAgentPasswordLength} characters`);

const classifierEnvSchema = z.object({
  // An empty value in .env means not set: read as a number, it would be 0 and send nothing to
  // review.
  CLASSIFICATION_REVIEW_THRESHOLD: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().min(0).max(1).optional(),
  ),
});

// The chat model of the classifier, the duplicate judge and the agent: Ollama by default, or the
// OpenAI API, for a machine without the memory the local model needs.
const chatModelEnvSchema = z.discriminatedUnion("MODEL_PROVIDER", [
  z.object({
    MODEL_PROVIDER: z.literal("ollama"),
    OLLAMA_BASE_URL: ollamaBaseUrl,
    OLLAMA_API_KEY: ollamaApiKey,
    OLLAMA_MODEL: z.string().min(1),
  }),
  z.object({
    MODEL_PROVIDER: z.literal("openai"),
    OPENAI_BASE_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https?$/ }).default(defaultOpenAIBaseUrl),
    ),
    // Empty when compose.production.yaml passes a setting left out of .env: no key.
    OPENAI_API_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    OPENAI_MODEL: z.string().min(1),
  }),
]);

export interface ChatModel {
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
}

// Model that turns help articles and questions into vectors, chosen in decision 010.
const defaultEmbeddingModel = "qwen3-embedding:0.6b";

// Where the vectors come from, chosen apart from the chat model: a service may offer one and not
// the other. Ollama by default; "openai" is any API that follows the OpenAI embeddings one.
const embeddingModelEnvSchema = z.discriminatedUnion("EMBEDDING_PROVIDER", [
  z.object({
    EMBEDDING_PROVIDER: z.literal("ollama"),
    OLLAMA_BASE_URL: ollamaBaseUrl,
    OLLAMA_API_KEY: ollamaApiKey,
    OLLAMA_EMBEDDING_MODEL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).default(defaultEmbeddingModel),
    ),
  }),
  z.object({
    EMBEDDING_PROVIDER: z.literal("openai"),
    EMBEDDING_BASE_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https?$/ }).default(defaultOpenAIBaseUrl),
    ),
    EMBEDDING_API_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    EMBEDDING_MODEL: z.string().min(1),
  }),
]);

export interface EmbeddingModel {
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  apiKey: string | undefined;
}

export interface ClassifierEnv {
  CLASSIFICATION_REVIEW_THRESHOLD: number;
  chatModel: ChatModel;
}
export type DatabaseEnv = z.infer<typeof databaseEnvSchema>;
export type AppDatabaseEnv = z.infer<typeof appDatabaseEnvSchema>;
export type ServerDatabaseEnv = z.infer<typeof serverDatabaseEnvSchema>;
export type TestDatabaseEnv = z.infer<typeof testDatabaseEnvSchema>;

function parseEnv<T>(schema: z.ZodType<T>, source: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function loadDatabaseEnv(source: NodeJS.ProcessEnv = process.env): DatabaseEnv {
  return parseEnv(databaseEnvSchema, source);
}

export function loadAppDatabaseEnv(source: NodeJS.ProcessEnv = process.env): AppDatabaseEnv {
  return parseEnv(appDatabaseEnvSchema, source);
}

export function loadServerDatabaseEnv(source: NodeJS.ProcessEnv = process.env): ServerDatabaseEnv {
  return parseEnv(serverDatabaseEnvSchema, source);
}

export function loadTestDatabaseEnv(source: NodeJS.ProcessEnv = process.env): TestDatabaseEnv {
  return parseEnv(testDatabaseEnvSchema, source);
}

export function loadChatModel(source: NodeJS.ProcessEnv = process.env): ChatModel {
  // Ollama when MODEL_PROVIDER is not set, as before the OpenAI API could be chosen.
  const provider =
    source.MODEL_PROVIDER === undefined || source.MODEL_PROVIDER === ""
      ? "ollama"
      : source.MODEL_PROVIDER;
  const env = parseEnv(chatModelEnvSchema, { ...source, MODEL_PROVIDER: provider });
  return env.MODEL_PROVIDER === "ollama"
    ? {
        provider: "ollama",
        baseUrl: env.OLLAMA_BASE_URL,
        model: env.OLLAMA_MODEL,
        apiKey: env.OLLAMA_API_KEY,
      }
    : {
        provider: "openai",
        baseUrl: env.OPENAI_BASE_URL,
        model: env.OPENAI_MODEL,
        apiKey: env.OPENAI_API_KEY,
      };
}

export function loadClassifierEnv(source: NodeJS.ProcessEnv = process.env): ClassifierEnv {
  const chatModel = loadChatModel(source);
  const { CLASSIFICATION_REVIEW_THRESHOLD: threshold } = parseEnv(classifierEnvSchema, source);
  return {
    CLASSIFICATION_REVIEW_THRESHOLD: threshold ?? defaultReviewThresholds[chatModel.provider],
    chatModel,
  };
}

export function loadEmbeddingModel(source: NodeJS.ProcessEnv = process.env): EmbeddingModel {
  // Ollama when EMBEDDING_PROVIDER is not set, as before another service could be chosen.
  const provider =
    source.EMBEDDING_PROVIDER === undefined || source.EMBEDDING_PROVIDER === ""
      ? "ollama"
      : source.EMBEDDING_PROVIDER;
  const env = parseEnv(embeddingModelEnvSchema, { ...source, EMBEDDING_PROVIDER: provider });
  return env.EMBEDDING_PROVIDER === "ollama"
    ? {
        provider: "ollama",
        baseUrl: env.OLLAMA_BASE_URL,
        model: env.OLLAMA_EMBEDDING_MODEL,
        apiKey: env.OLLAMA_API_KEY,
      }
    : {
        provider: "openai",
        baseUrl: env.EMBEDDING_BASE_URL,
        model: env.EMBEDDING_MODEL,
        apiKey: env.EMBEDDING_API_KEY,
      };
}
