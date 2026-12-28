import { modelContextTokens } from "@request-agent/core";
import { type LanguageModel, streamText } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type ModelService, startModelService } from "../../test/model-service.ts";
import { agentModel } from "./model.ts";

let service: ModelService;

beforeEach(async () => {
  service = await startModelService();
  // The fetch of Node.js gives up after 300 s: no call of a model may go through it.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("The fetch of Node.js was called")));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await service.stop();
});

// eve describes a model with fewer properties than the AI SDK asks for.
const isLanguageModel = (model: unknown): model is Exclude<LanguageModel, string> =>
  typeof model === "object" && model !== null && "doGenerate" in model && "supportedUrls" in model;

// Asks the model for an answer the way eve does: streamed, with the options of the agent.
async function ask(settings: NodeJS.ProcessEnv) {
  const { model, modelOptions } = agentModel(settings);
  if (!isLanguageModel(model)) {
    throw new Error("The agent has no model that can be called");
  }
  const { text, usage } = streamText({ model, prompt: "Bonjour", ...modelOptions });
  return { text: await text, usage: await usage, call: service.calls[0] };
}

describe("the model of the agent", () => {
  it("calls Ollama without its thinking, in the window of the classifier", async () => {
    const settings = {
      MODEL_PROVIDER: "ollama",
      OLLAMA_BASE_URL: `${service.url}/api`,
      OLLAMA_MODEL: "ornith:9b",
      OLLAMA_API_KEY: "key-of-the-proxy",
    };

    const { text, call } = await ask(settings);

    expect(text).toBe("Bonjour");
    expect(call).toMatchObject({
      path: "/api/chat",
      authorization: "Bearer key-of-the-proxy",
      body: { model: "ornith:9b", think: false, options: { num_ctx: modelContextTokens } },
    });
    expect(agentModel(settings).modelContextWindowTokens).toBe(modelContextTokens);
  });

  it("runs on Ollama when no provider is chosen", () => {
    expect(agentModel({ OLLAMA_BASE_URL: "http://127.0.0.1:11434/api" }).model).toMatchObject({
      modelId: "ornith:9b",
    });
  });

  it("asks a model of OpenAI that can reason not to, since it refuses the tools otherwise", async () => {
    const { text, usage, call } = await ask({
      MODEL_PROVIDER: "openai",
      OPENAI_BASE_URL: service.url,
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-6-sol",
    });

    expect(text).toBe("Bonjour");
    // The service only counts the tokens of a streamed answer when it is asked to.
    expect(usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    expect(call).toMatchObject({
      path: "/chat/completions",
      authorization: "Bearer sk-test",
      body: { model: "gpt-6-sol", reasoning_effort: "none" },
    });
  });

  it("sends no reasoning effort to a model that refuses the setting, nor a key it does not have", async () => {
    const { call } = await ask({
      MODEL_PROVIDER: "openai",
      OPENAI_BASE_URL: service.url,
      OPENAI_API_KEY: "",
      OPENAI_MODEL: "gpt-4.1-mini",
    });

    expect(call?.authorization).toBeUndefined();
    expect(call?.body).not.toHaveProperty("reasoning_effort");
    expect(call?.body).not.toHaveProperty("options");
  });

  it("asks OpenAI not to keep the messages, whatever the settings of the account", () => {
    const { modelOptions } = agentModel({ MODEL_PROVIDER: "openai", OPENAI_MODEL: "gpt-4.1-mini" });

    expect(modelOptions).toEqual({ providerOptions: { openaiCompatible: { store: false } } });
  });

  it("uses a larger window with a service of the OpenAI kind", () => {
    const { model, modelContextWindowTokens } = agentModel({ MODEL_PROVIDER: "openai" });

    expect(model).toMatchObject({ provider: "openai-compatible.chat", modelId: "gpt-6-sol" });
    expect(modelContextWindowTokens).toBeGreaterThan(modelContextTokens);
  });
});
