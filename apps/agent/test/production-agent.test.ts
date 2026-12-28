import {
  agentServerUsername,
  agentTurnReplySchema,
  type AgentTurnRequest,
  prepareTurn,
} from "@request-agent/core";
import {
  bruno,
  classified,
  seedDatabase,
  storeMessage,
  useTestDatabase,
} from "@request-agent/core/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";

import { type AgentProcess, buildAgent, productionAgentRoot, startAgent } from "./agent-process.ts";
import { type ModelService, startModelService } from "./model-service.ts";

// The agent as it is deployed: built without its settings, then started with them. The services of
// the models are played by a server of this machine.
const buildTimeoutMs = 180_000;
const password = "password-of-the-production-agent-in-the-tests";
const getDatabase = useTestDatabase();

let service: ModelService;

beforeAll(async () => {
  service = await startModelService();
  await buildAgent(productionAgentRoot);
}, buildTimeoutMs);

afterAll(async () => {
  await service.stop();
});

beforeEach(async () => {
  service.calls.length = 0;
  await seedDatabase(getDatabase());
});

async function answerOf(agent: AgentProcess) {
  const messageId = await storeMessage(getDatabase(), { sender: bruno, bodyText: "Bonjour" });
  const turn = classified(
    await prepareTurn(getDatabase(), { messageId, trust: "VERIFIED", channelAddress: null }),
  );
  const request: AgentTurnRequest = {
    turn,
    information: "Information computed by the system for the message to handle: none.",
    text: "Bonjour",
    timeoutMs: 60_000,
  };
  const credentials = Buffer.from(`${agentServerUsername}:${password}`).toString("base64");
  const response = await fetch(`${agent.url}/eve/v1/kira/messages/${messageId}`, {
    method: "POST",
    headers: { authorization: `Basic ${credentials}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return agentTurnReplySchema.parse(await response.json());
}

async function withAgent(settings: NodeJS.ProcessEnv) {
  const agent = await startAgent(productionAgentRoot, {
    SERVER_DATABASE_URL: inject("testServerDatabaseUrl"),
    AGENT_PASSWORD: password,
    // Its own setting, which the agent checks when it starts whatever the chat model.
    EMBEDDING_PROVIDER: "openai",
    EMBEDDING_BASE_URL: service.url,
    EMBEDDING_MODEL: "none",
    ...settings,
  });
  try {
    return await answerOf(agent);
  } finally {
    await agent.stop();
  }
}

describe("the agent as it is deployed", () => {
  it("runs a model of OpenAI with the settings it gets when it starts", async () => {
    const reply = await withAgent({
      MODEL_PROVIDER: "openai",
      OPENAI_BASE_URL: service.url,
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-6-sol",
    });

    expect(reply).toMatchObject({
      result: { answer: "Bonjour", modelCalls: [{ inputTokens: 12, outputTokens: 3 }] },
    });
    expect(service.calls[0]).toMatchObject({
      path: "/chat/completions",
      body: { model: "gpt-6-sol", reasoning_effort: "none" },
    });
  }, 90_000);

  it("runs a model of Ollama without its thinking, in the window of the classifier", async () => {
    const reply = await withAgent({
      MODEL_PROVIDER: "ollama",
      OLLAMA_BASE_URL: `${service.url}/api`,
      OLLAMA_MODEL: "ornith:9b",
    });

    expect(reply).toMatchObject({ result: { answer: "Bonjour" } });
    expect(service.calls[0]).toMatchObject({
      path: "/api/chat",
      body: { model: "ornith:9b", think: false, options: { num_ctx: 8192 } },
    });
  }, 90_000);
});
