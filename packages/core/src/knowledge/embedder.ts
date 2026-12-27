import { z } from "zod";

import { ollamaHeaders } from "../classification/ollama.ts";
import { patientFetch } from "../classification/patient-fetch.ts";
import { embeddingDimensions } from "../db/schema.ts";
import type { EmbeddingModel } from "../env.ts";

export interface Embedder {
  // Name of the model, stored with each vector.
  model: string;
  embed: (texts: string[], kind: "query" | "document") => Promise<number[][]>;
}

export interface OllamaEmbedderOptions {
  // Ollama API endpoint, ending with /api.
  baseUrl: string;
  model: string;
  timeoutMs: number;
  // Bearer token of an authenticating proxy in front of Ollama, as for the classifier.
  apiKey?: string;
  fetch?: typeof fetch;
}

const responseSchema = z.object({ embeddings: z.array(z.array(z.number())) });

// Qwen3 embedding models find better matches when the question says what it is looking for, and
// the documents are left as they are (model card of Qwen/Qwen3-Embedding-0.6B).
const qwenTask =
  "Given a question from a user of a software product, retrieve the help article that answers it";

function asQuery(model: string, text: string): string {
  return model.startsWith("qwen3-embedding") ? `Instruct: ${qwenTask}\nQuery: ${text}` : text;
}

function checkVectors(model: string, vectors: number[][], texts: string[]): number[][] {
  if (
    vectors.length !== texts.length ||
    vectors.some((vector) => vector.length !== embeddingDimensions)
  ) {
    throw new Error(
      `The embedding model ${model} must return one vector of ${embeddingDimensions} numbers per text`,
    );
  }
  return vectors;
}

// Computes vectors with the documented /api/embed endpoint of Ollama.
export function createOllamaEmbedder(options: OllamaEmbedderOptions): Embedder {
  const send = options.fetch ?? patientFetch;
  return {
    model: options.model,
    embed: async (texts, kind) => {
      const response = await send(`${options.baseUrl}/embed`, {
        method: "POST",
        headers: ollamaHeaders(options.apiKey),
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: options.model,
          input: kind === "query" ? texts.map((text) => asQuery(options.model, text)) : texts,
        }),
      });
      if (!response.ok) {
        throw new Error(`Ollama answered ${response.status}`);
      }
      const { embeddings } = responseSchema.parse(await response.json());
      return checkVectors(options.model, embeddings, texts);
    },
  };
}

export interface OpenAIEmbedderOptions {
  // Endpoint of an API that follows the OpenAI one, such as https://api.openai.com/v1.
  baseUrl: string;
  model: string;
  timeoutMs: number;
  // Left out for a server that asks for none.
  apiKey?: string;
  fetch?: typeof fetch;
}

const openAIResponseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
});

// Computes vectors with the /embeddings endpoint of the OpenAI API, which many other services copy.
// It asks for the number of numbers the database stores: models that can shorten their vectors
// (text-embedding-3 and later at OpenAI) do, and the check below refuses any other size.
export function createOpenAIEmbedder(options: OpenAIEmbedderOptions): Embedder {
  const send = options.fetch ?? patientFetch;
  return {
    model: options.model,
    embed: async (texts, kind) => {
      const response = await send(`${options.baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        headers: ollamaHeaders(options.apiKey),
        signal: AbortSignal.timeout(options.timeoutMs),
        body: JSON.stringify({
          model: options.model,
          input: kind === "query" ? texts.map((text) => asQuery(options.model, text)) : texts,
          dimensions: embeddingDimensions,
        }),
      });
      if (!response.ok) {
        throw new Error(`The embedding API answered ${response.status}`);
      }
      const { data } = openAIResponseSchema.parse(await response.json());
      const vectors = data.toSorted((a, b) => a.index - b.index).map((item) => item.embedding);
      return checkVectors(options.model, vectors, texts);
    },
  };
}

// The embedder of the service chosen in the settings.
export function createEmbedder(
  model: EmbeddingModel,
  options: { timeoutMs: number; fetch?: typeof fetch },
): Embedder {
  return model.provider === "ollama"
    ? createOllamaEmbedder({
        ...options,
        baseUrl: model.baseUrl,
        model: model.model,
        apiKey: model.apiKey,
      })
    : createOpenAIEmbedder({
        ...options,
        baseUrl: model.baseUrl,
        model: model.model,
        apiKey: model.apiKey,
      });
}
