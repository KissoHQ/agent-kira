import {
  agentPassword,
  type EmbeddingModel,
  loadEmbeddingModel,
  loadServerDatabaseEnv,
  timeoutSeconds,
} from "@request-agent/core";
import { z } from "zod";

const agentEnvSchema = z.object({
  // One call that turns a question into a vector, to search the help articles.
  EMBEDDING_TIMEOUT_SECONDS: timeoutSeconds(60),
  AGENT_PASSWORD: agentPassword,
});

export interface AgentEnv {
  embeddingModel: EmbeddingModel;
  embeddingTimeoutMs: number;
  password: string;
  databaseUrl: string;
}

export function parseAgentEnv(source: NodeJS.ProcessEnv): AgentEnv {
  const result = agentEnvSchema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  const env = result.data;
  return {
    embeddingModel: loadEmbeddingModel(source),
    embeddingTimeoutMs: env.EMBEDDING_TIMEOUT_SECONDS * 1000,
    password: env.AGENT_PASSWORD,
    databaseUrl: loadServerDatabaseEnv(source).SERVER_DATABASE_URL,
  };
}

let cached: AgentEnv | undefined;

// eve runs the top-level code of the agent files while it builds them too, without the settings
// of the server: they are read when the first request needs them.
export function agentEnv(): AgentEnv {
  cached ??= parseAgentEnv(process.env);
  return cached;
}
