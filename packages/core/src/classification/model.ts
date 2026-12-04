import { askOllama, type Logprobs } from "./ollama.ts";
import { askOpenAI } from "./openai.ts";

export type ModelProvider = "ollama" | "openai";

// Where the chat model of the classifier and the duplicate judge runs: Ollama on a machine of the
// team, or the OpenAI API. Both return the probabilities of the tokens the confidence is read from.
export interface ChatModelOptions {
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  // Required by the OpenAI API. For Ollama, the key of an authenticating proxy in front of it.
  apiKey?: string;
  fetch?: typeof fetch;
}

export async function askModel(
  options: ChatModelOptions,
  request: { system: string; user: string; format: unknown },
): Promise<{ content: string; logprobs: Logprobs }> {
  if (options.provider === "ollama") {
    return askOllama(options, request);
  }
  if (options.apiKey === undefined) {
    throw new Error("The OpenAI API needs a key");
  }
  return askOpenAI({ ...options, apiKey: options.apiKey }, request);
}
