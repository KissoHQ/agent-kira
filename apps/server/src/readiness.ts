import { patientFetch } from "@request-agent/core";
import { Hono } from "hono";

// Whether the server can do its work, for an orchestrator that sends it messages only when it can.
// /health only says that the process answers; /ready also checks what the work needs.

export type ChannelState = "off" | "starting" | "on" | "error";

export interface ReadinessChecks {
  // Whether the database answers.
  database: () => Promise<boolean>;
  // Whether the model answers: Ollama with the model of the agent, or a service of the OpenAI kind
  // that accepts the key and lists the model.
  model: () => Promise<boolean>;
  // Whether the agent, in its own process, answers and reaches the database.
  agent: () => Promise<boolean>;
}

export interface ReadinessReport {
  ready: boolean;
  database: "ok" | "down";
  model: "ok" | "down";
  agent: "ok" | "down";
  channels: Record<string, ChannelState>;
}

export function createReadiness(checks: ReadinessChecks) {
  const channels = new Map<string, ChannelState>();
  return {
    setChannel(name: string, state: ChannelState): void {
      channels.set(name, state);
    },
    async report(): Promise<ReadinessReport> {
      const [database, model, agent] = await Promise.all([
        checks.database(),
        checks.model(),
        checks.agent(),
      ]);
      const states = Object.fromEntries(channels);
      const channelsReady = [...channels.values()].every(
        (state) => state === "on" || state === "off",
      );
      return {
        ready: database && model && agent && channelsReady,
        database: database ? "ok" : "down",
        model: model ? "ok" : "down",
        agent: agent ? "ok" : "down",
        channels: states,
      };
    },
  };
}

export type Readiness = ReturnType<typeof createReadiness>;

// Longest wait for Ollama or the OpenAI API to answer about the model.
const modelCheckTimeoutMs = 5000;

// Whether Ollama answers its documented /api/tags and lists the model, with or without the
// implicit ":latest" tag.
export async function ollamaHasModel(options: {
  baseUrl: string;
  model: string;
  headers: Record<string, string>;
  fetch?: typeof fetch;
}): Promise<boolean> {
  const send = options.fetch ?? patientFetch;
  try {
    const response = await send(`${options.baseUrl.replace(/\/$/, "")}/tags`, {
      headers: options.headers,
      signal: AbortSignal.timeout(modelCheckTimeoutMs),
    });
    if (!response.ok) {
      return false;
    }
    const body: unknown = await response.json();
    const models =
      typeof body === "object" && body !== null && "models" in body && Array.isArray(body.models)
        ? body.models
        : [];
    return models.some(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        "name" in entry &&
        (entry.name === options.model || entry.name === `${options.model}:latest`),
    );
  } catch {
    return false;
  }
}

// Whether the service accepts the key and lists the model in GET /models. Services of the OpenAI
// kind serve that list, but not all of them serve GET /models/{model}: Gate answers it with 404.
export async function openAIHasModel(options: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: typeof fetch;
}): Promise<boolean> {
  const send = options.fetch ?? patientFetch;
  try {
    const response = await send(`${options.baseUrl.replace(/\/$/, "")}/models`, {
      headers: options.apiKey === undefined ? {} : { authorization: `Bearer ${options.apiKey}` },
      signal: AbortSignal.timeout(modelCheckTimeoutMs),
    });
    if (!response.ok) {
      return false;
    }
    const body: unknown = await response.json();
    const models =
      typeof body === "object" && body !== null && "data" in body && Array.isArray(body.data)
        ? body.data
        : [];
    return models.some(
      (entry: unknown) =>
        typeof entry === "object" && entry !== null && "id" in entry && entry.id === options.model,
    );
  } catch {
    return false;
  }
}

// /health, 200 while the process answers, and /ready: 200 when everything is ready, 503 otherwise,
// with what is not.
export function createHealthApp(readiness: Readiness): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", async (c) => {
    const report = await readiness.report();
    return c.json(report, report.ready ? 200 : 503);
  });
  return app;
}
