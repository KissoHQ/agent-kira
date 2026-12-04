import { describe, expect, it } from "vitest";

import {
  loadAppDatabaseEnv,
  loadChatModel,
  loadServerDatabaseEnv,
  loadClassifierEnv,
  loadDatabaseEnv,
  loadKnowledgeEnv,
  loadTestDatabaseEnv,
} from "./env.ts";

describe("loadDatabaseEnv", () => {
  it("returns the database URL when it is a PostgreSQL URL", () => {
    const env = { DATABASE_URL: "postgresql://user:secret@127.0.0.1:5433/request_agent" };
    expect(loadDatabaseEnv(env)).toEqual(env);
  });

  it("rejects a URL of another protocol", () => {
    expect(() => loadDatabaseEnv({ DATABASE_URL: "mysql://127.0.0.1/db" })).toThrow(/DATABASE_URL/);
  });

  it("rejects a missing URL", () => {
    expect(() => loadDatabaseEnv({})).toThrow(/DATABASE_URL/);
  });
});

describe("loadTestDatabaseEnv", () => {
  it("rejects a missing test database URL", () => {
    expect(() => loadTestDatabaseEnv({})).toThrow(/TEST_DATABASE_URL/);
  });
});

describe("loadAppDatabaseEnv", () => {
  it("returns the URL when it connects as the application role with a password", () => {
    const env = {
      APP_DATABASE_URL: "postgresql://request_agent_app:secret@127.0.0.1:5433/request_agent",
    };
    expect(loadAppDatabaseEnv(env)).toEqual(env);
  });

  it("rejects another role, which could have more rights", () => {
    const env = {
      APP_DATABASE_URL: "postgresql://request_agent:secret@127.0.0.1:5433/request_agent",
    };
    expect(() => loadAppDatabaseEnv(env)).toThrow(/request_agent_app/);
  });

  it("rejects a URL without a password", () => {
    const env = { APP_DATABASE_URL: "postgresql://request_agent_app@127.0.0.1:5433/request_agent" };
    expect(() => loadAppDatabaseEnv(env)).toThrow(/APP_DATABASE_URL/);
  });
});

describe("loadClassifierEnv", () => {
  const ollama = { OLLAMA_BASE_URL: "http://127.0.0.1:11434/api", OLLAMA_MODEL: "ornith:9b" };

  it("uses the measured review threshold by default", () => {
    expect(loadClassifierEnv(ollama).CLASSIFICATION_REVIEW_THRESHOLD).toBe(0.8);
    expect(
      loadClassifierEnv({ ...ollama, CLASSIFICATION_REVIEW_THRESHOLD: "" })
        .CLASSIFICATION_REVIEW_THRESHOLD,
    ).toBe(0.8);
  });

  it("reads a threshold between 0 and 1", () => {
    expect(
      loadClassifierEnv({ ...ollama, CLASSIFICATION_REVIEW_THRESHOLD: "0.9" })
        .CLASSIFICATION_REVIEW_THRESHOLD,
    ).toBe(0.9);
    expect(() => loadClassifierEnv({ ...ollama, CLASSIFICATION_REVIEW_THRESHOLD: "80" })).toThrow(
      /CLASSIFICATION_REVIEW_THRESHOLD/,
    );
  });
});

describe("loadChatModel", () => {
  const ollama = { OLLAMA_BASE_URL: "http://127.0.0.1:11434/api", OLLAMA_MODEL: "ornith:9b" };
  const openai = { MODEL_PROVIDER: "openai", OPENAI_API_KEY: "sk-test", OPENAI_MODEL: "gpt-test" };

  it("uses Ollama when no provider is chosen, as before", () => {
    const expected = {
      provider: "ollama",
      baseUrl: ollama.OLLAMA_BASE_URL,
      model: "ornith:9b",
      apiKey: undefined,
    };
    expect(loadChatModel(ollama)).toEqual(expected);
    expect(loadChatModel({ ...ollama, MODEL_PROVIDER: "" })).toEqual(expected);
  });

  it("reads the OpenAI settings, with the official endpoint by default", () => {
    expect(loadChatModel(openai)).toEqual({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-test",
      apiKey: "sk-test",
    });
    expect(loadChatModel({ ...openai, OPENAI_BASE_URL: "https://gate.example/v1" }).baseUrl).toBe(
      "https://gate.example/v1",
    );
  });

  it("needs no key for a service of the OpenAI kind that asks for none", () => {
    const { OPENAI_API_KEY: _key, ...withoutKey } = openai;
    const local = { ...withoutKey, OPENAI_BASE_URL: "http://127.0.0.1:8000/v1" };

    expect(loadChatModel(local)).toMatchObject({ provider: "openai", apiKey: undefined });
    expect(loadChatModel({ ...local, OPENAI_API_KEY: "" }).apiKey).toBeUndefined();
  });

  it("names what is missing, and refuses an unknown provider", () => {
    expect(() => loadChatModel({ MODEL_PROVIDER: "openai" })).toThrow(/OPENAI_MODEL/);
    expect(() => loadChatModel({ OLLAMA_BASE_URL: ollama.OLLAMA_BASE_URL })).toThrow(
      /OLLAMA_MODEL/,
    );
    expect(() => loadChatModel({ ...ollama, MODEL_PROVIDER: "gate" })).toThrow(/MODEL_PROVIDER/);
  });

  it("does not need the settings of Ollama with the OpenAI API", () => {
    expect(loadClassifierEnv(openai).chatModel.provider).toBe("openai");
  });
});

describe("loadKnowledgeEnv", () => {
  const base = { OLLAMA_BASE_URL: "http://127.0.0.1:11434/api" };

  it("uses the embedding model chosen in decision 010 by default", () => {
    expect(loadKnowledgeEnv(base).OLLAMA_EMBEDDING_MODEL).toBe("qwen3-embedding:0.6b");
  });

  it("reads another embedding model", () => {
    expect(
      loadKnowledgeEnv({ ...base, OLLAMA_EMBEDDING_MODEL: "bge-m3" }).OLLAMA_EMBEDDING_MODEL,
    ).toBe("bge-m3");
  });
});

describe("loadServerDatabaseEnv", () => {
  it("returns the URL of the role of the agent server, and refuses any other role", () => {
    const env = {
      SERVER_DATABASE_URL: "postgresql://request_agent_server:secret@127.0.0.1:5433/request_agent",
    };
    expect(loadServerDatabaseEnv(env)).toEqual(env);
    expect(() =>
      loadServerDatabaseEnv({
        SERVER_DATABASE_URL: "postgresql://request_agent_app:secret@127.0.0.1:5433/request_agent",
      }),
    ).toThrow(/request_agent_server/);
  });
});
