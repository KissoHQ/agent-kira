import { modelContextTokens } from "@request-agent/core";
import { generateText, type LanguageModel } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

// The agent reads MODEL_PROVIDER when its file loads, and the tests read the .env of the project:
// each test sets the provider, then loads the file again.
async function loadAgent(provider: "ollama" | "openai") {
  vi.stubEnv("MODEL_PROVIDER", provider);
  vi.resetModules();
  const loaded = await import("./agent.ts");
  return loaded.default;
}

// eve describes a model with fewer properties than the AI SDK asks for.
const isLanguageModel = (model: unknown): model is Exclude<LanguageModel, string> =>
  typeof model === "object" && model !== null && "doGenerate" in model && "supportedUrls" in model;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the agent", () => {
  it("turns off the thinking mode of Ollama and asks for the context window of the classifier", async () => {
    expect(await loadAgent("ollama")).toMatchObject({
      modelContextWindowTokens: modelContextTokens,
      modelOptions: {
        providerOptions: {
          ollama: { think: false, options: { num_ctx: modelContextTokens } },
        },
      },
    });
  });

  it("uses the model of the OpenAI API, without the options of Ollama", async () => {
    vi.stubEnv("OPENAI_MODEL", "gpt-4.1-mini");
    const agent = await loadAgent("openai");
    expect(agent).toMatchObject({
      model: { provider: "openai-compatible.chat", modelId: "gpt-4.1-mini" },
      modelContextWindowTokens: modelContextTokens,
      modelOptions: { providerOptions: { openaiCompatible: {} } },
    });
  });

  it("asks a model that can reason not to, since it refuses the tools of the agent otherwise", async () => {
    vi.stubEnv("OPENAI_MODEL", "gpt-6-luna");
    expect(await loadAgent("openai")).toMatchObject({
      modelOptions: { providerOptions: { openaiCompatible: { reasoningEffort: "none" } } },
    });
  });

  it("calls a service without a key, and without the reasoning of its model", async () => {
    vi.stubEnv("OPENAI_MODEL", "gpt-6-luna");
    vi.stubEnv("OPENAI_API_KEY", "");
    const calls: Request[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      calls.push(new Request(url, init));
      return Promise.resolve(
        Response.json({ choices: [{ message: { content: "Bonjour" }, finish_reason: "stop" }] }),
      );
    });
    const { model, modelOptions } = await loadAgent("openai");
    if (!isLanguageModel(model)) {
      throw new Error("The agent has no model that can be called");
    }
    const { text } = await generateText({ model, prompt: "Bonjour", ...modelOptions });

    expect(text).toBe("Bonjour");
    expect(calls[0]?.headers.has("authorization")).toBe(false);
    expect(await calls[0]?.json()).toMatchObject({ model: "gpt-6-luna", reasoning_effort: "none" });
  });

  it("has none of the tools of eve, and has eve delete each session when it ends", async () => {
    expect(await loadAgent("ollama")).toMatchObject({
      defaultTools: false,
      experimental: { workflow: { retention: 0 } },
    });
  });
});
