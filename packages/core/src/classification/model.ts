import { askOllama, type Logprobs, modelContextTokens } from "./ollama.ts";
import { askOpenAI } from "./openai.ts";

export type ModelProvider = "ollama" | "openai";

// Where the chat model of the classifier and the duplicate judge runs: Ollama on a machine of the
// team, or the OpenAI API. Both return the probabilities of the tokens the confidence is read from.
export interface ChatModelOptions {
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  // Sent only when set: a service of the OpenAI kind may ask for none, as Ollama does on this machine.
  apiKey?: string;
  fetch?: typeof fetch;
}

// A service of the OpenAI kind does not tell the window of its models. Those of OpenAI hold far more
// than this; another service may run a smaller one.
const serviceContextTokens = 32_768;

// Tokens of text the chat model reads and writes in one call.
export const contextTokensOf = (provider: ModelProvider): number =>
  provider === "ollama" ? modelContextTokens : serviceContextTokens;

export async function askModel(
  options: ChatModelOptions,
  request: { system: string; user: string; format: unknown },
): Promise<{ content: string; logprobs: Logprobs }> {
  if (options.provider === "ollama") {
    return askOllama(options, request);
  }
  return askOpenAI(options, request);
}
