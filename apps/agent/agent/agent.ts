import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  defaultOpenAIBaseUrl,
  modelContextTokens,
  patientFetch,
  reasoningEffortOf,
} from "@request-agent/core";
import { defineAgent } from "eve";
import { createOllama } from "ollama-ai-provider-v2";

// The settings are read as they are here: eve also loads this file while it builds, without the
// settings of the server. The channel of the agent checks them when the first request comes.
// MODEL_PROVIDER chooses where the model runs, as for the classifier: Ollama by default, or the
// OpenAI API.
const useOpenAI = process.env.MODEL_PROVIDER === "openai";

function ollamaModel() {
  const apiKey = process.env.OLLAMA_API_KEY;
  const ollama = createOllama({
    baseURL: process.env.OLLAMA_BASE_URL,
    headers:
      apiKey === undefined || apiKey === "" ? undefined : { authorization: `Bearer ${apiKey}` },
    fetch: patientFetch,
  });
  return ollama(process.env.OLLAMA_MODEL ?? "ornith:9b");
}

const openAIModelName = process.env.OPENAI_MODEL || "gpt-4.1-mini";

function openAIModel() {
  const openai = createOpenAICompatible({
    // Not "openai": for that provider name, eve adds options of the official OpenAI provider
    // (promptCacheKey, safetyIdentifier), which this provider sends as they are and the API refuses.
    name: "openai-compatible",
    baseURL: process.env.OPENAI_BASE_URL || defaultOpenAIBaseUrl,
    apiKey: process.env.OPENAI_API_KEY || undefined,
    // Without it, the service does not count the tokens of an answer it streams: eve would never know
    // that the window is full, nor the log what a message costs.
    includeUsage: true,
  });
  return openai.chatModel(openAIModelName);
}

// The provider sends no `reasoning_effort` when it is not set.
const reasoningEffort = reasoningEffortOf(openAIModelName);
const openAIOptions: Record<string, string> =
  reasoningEffort === undefined ? {} : { reasoningEffort };

export default defineAgent({
  model: useOpenAI ? openAIModel() : ollamaModel(),
  // The window of the classifier too, so Ollama keeps one model loaded between them. eve summarizes
  // the conversation when it fills 90% of it.
  modelContextWindowTokens: modelContextTokens,
  modelOptions: useOpenAI
    ? { providerOptions: { openaiCompatible: openAIOptions } }
    : {
        providerOptions: {
          // Thinking more than triples the answer time on a CPU (decision 001), so it is turned
          // off.
          ollama: { think: false, options: { num_ctx: modelContextTokens } },
        },
      },
  // No tool of eve: the agent can neither run code, read files nor reach the web. Its only tools
  // are the ones of the requests, in tools/.
  defaultTools: false,
  experimental: {
    // eve deletes what it stored about a session when the session ends, once the message is
    // handled: the database of KIRA stays the only copy of the messages.
    workflow: { retention: 0 },
  },
});
