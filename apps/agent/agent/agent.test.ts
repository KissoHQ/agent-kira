import { modelContextTokens } from "@request-agent/core";
import { afterEach, describe, expect, it, vi } from "vitest";

// The agent reads MODEL_PROVIDER when its file loads, and the tests read the .env of the project:
// each test sets the provider, then loads the file again.
async function loadAgent(provider: "ollama" | "openai") {
  vi.stubEnv("MODEL_PROVIDER", provider);
  vi.resetModules();
  const loaded = await import("./agent.ts");
  return loaded.default;
}

afterEach(() => {
  vi.unstubAllEnvs();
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

  it("has none of the tools of eve, and has eve delete each session when it ends", async () => {
    expect(await loadAgent("ollama")).toMatchObject({
      defaultTools: false,
      experimental: { workflow: { retention: 0 } },
    });
  });
});
