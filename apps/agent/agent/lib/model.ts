import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  contextTokensOf,
  defaultOpenAIBaseUrl,
  type ModelProvider,
  patientFetch,
  reasoningEffortOf,
  storageOf,
} from "@request-agent/core";
import type { AgentModelOptionsDefinition } from "eve";
import type { EveLanguageModel } from "eve/models";
import { createOllama } from "ollama-ai-provider-v2";

export interface AgentModel {
  model: EveLanguageModel;
  // eve summarizes the conversation when it fills 90% of this window.
  modelContextWindowTokens: number;
  modelOptions: AgentModelOptionsDefinition;
}

function ollamaModel(source: NodeJS.ProcessEnv): AgentModel {
  const apiKey = source.OLLAMA_API_KEY;
  const ollama = createOllama({
    baseURL: source.OLLAMA_BASE_URL,
    headers:
      apiKey === undefined || apiKey === "" ? undefined : { authorization: `Bearer ${apiKey}` },
    fetch: patientFetch,
  });
  // The window of the classifier too, so Ollama keeps one model loaded between them.
  const contextTokens = contextTokensOf("ollama");
  return {
    model: ollama(source.OLLAMA_MODEL || "ornith:9b"),
    modelContextWindowTokens: contextTokens,
    modelOptions: {
      providerOptions: {
        // Thinking more than triples the answer time on a CPU (decision 001), so it is turned off.
        ollama: { think: false, options: { num_ctx: contextTokens } },
      },
    },
  };
}

function openAIModel(source: NodeJS.ProcessEnv): AgentModel {
  const name = source.OPENAI_MODEL || "gpt-6-sol";
  const baseURL = source.OPENAI_BASE_URL || defaultOpenAIBaseUrl;
  const openai = createOpenAICompatible({
    // Not "openai": for that provider name, eve adds options of the official OpenAI provider
    // (promptCacheKey, safetyIdentifier), which this provider sends as they are and the API refuses.
    name: "openai-compatible",
    baseURL,
    apiKey: source.OPENAI_API_KEY || undefined,
    fetch: patientFetch,
    // Without it, the service does not count the tokens of an answer it streams: eve would never know
    // that the window is full, nor the log what a message costs.
    includeUsage: true,
  });
  // The provider sends no `reasoning_effort` when it is not set.
  const reasoningEffort = reasoningEffortOf(name);
  return {
    model: openai.chatModel(name),
    modelContextWindowTokens: contextTokensOf("openai"),
    modelOptions: {
      providerOptions: {
        openaiCompatible: {
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          ...storageOf(baseURL),
        },
      },
    },
  };
}

// Where the model runs, as for the classifier: Ollama by default, or the OpenAI API.
export const modelProviderOf = (source: NodeJS.ProcessEnv): ModelProvider =>
  source.MODEL_PROVIDER === "openai" ? "openai" : "ollama";

// The model of the agent and its options, from the settings of the server.
export function agentModel(source: NodeJS.ProcessEnv): AgentModel {
  return modelProviderOf(source) === "openai" ? openAIModel(source) : ollamaModel(source);
}
