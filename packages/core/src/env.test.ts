import { describe, expect, it } from "vitest";

import {
  loadAppDatabaseEnv,
  loadChatModel,
  loadPurgeDatabaseEnv,
  loadSealer,
  loadServerDatabaseEnv,
  loadClassifierEnv,
  loadDatabaseEnv,
  loadEmbeddingModel,
  loadTestDatabaseEnv,
} from "./env.ts";

const at = (host: string) => ({
  DATABASE_URL: `postgresql://request_agent:change-me@${host}/request_agent`,
});

describe("loadDatabaseEnv", () => {
  it("returns the database URL when it is a PostgreSQL URL", () => {
    const env = { DATABASE_URL: "postgresql://user:secret@127.0.0.1:5433/request_agent" };
    expect(loadDatabaseEnv(env)).toEqual(env);
  });

  it("rejects a URL of another protocol", () => {
    expect(() => loadDatabaseEnv({ DATABASE_URL: "mysql://127.0.0.1/db" })).toThrow(/DATABASE_URL/);
  });

  it("rejects a text that is not a URL, by naming the setting", () => {
    expect(() => loadDatabaseEnv({ DATABASE_URL: "postgres" })).toThrow(/DATABASE_URL/);
  });

  it("accepts the password of the example on this machine only", () => {
    expect(loadDatabaseEnv(at("127.0.0.1:5433"))).toEqual(at("127.0.0.1:5433"));
    expect(() => loadDatabaseEnv(at("postgres:5432"))).toThrow(/the one of the example/);
    expect(() =>
      loadServerDatabaseEnv({
        SERVER_DATABASE_URL: "postgresql://request_agent_server:change-me-three@postgres/kira",
      }),
    ).toThrow(/the one of the example/);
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

  it("rejects a password that the migrations could not give to the role", () => {
    for (const password of ["clé-de-la-base", "100%-sure"]) {
      const APP_DATABASE_URL = `postgresql://request_agent_app:${password}@postgres:5432/x`;
      expect(() => loadAppDatabaseEnv({ APP_DATABASE_URL })).toThrow(/APP_DATABASE_URL/);
    }
    const APP_DATABASE_URL = "postgresql://request_agent_app:100%25-sure@postgres:5432/x";
    expect(loadAppDatabaseEnv({ APP_DATABASE_URL })).toEqual({ APP_DATABASE_URL });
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

  it("asks more confidence of a model of the OpenAI kind, which is surer of itself", () => {
    const openai = { MODEL_PROVIDER: "openai", OPENAI_MODEL: "gpt-6-sol" };

    expect(loadClassifierEnv(openai).CLASSIFICATION_REVIEW_THRESHOLD).toBe(0.99);
    expect(
      loadClassifierEnv({ ...openai, CLASSIFICATION_REVIEW_THRESHOLD: "0.5" })
        .CLASSIFICATION_REVIEW_THRESHOLD,
    ).toBe(0.5);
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

  it("reads the address of Ollama with or without a slash at its end", () => {
    const written = { ...ollama, OLLAMA_BASE_URL: `${ollama.OLLAMA_BASE_URL}/` };
    expect(loadChatModel(written).baseUrl).toBe(ollama.OLLAMA_BASE_URL);
    expect(loadEmbeddingModel(written).baseUrl).toBe(ollama.OLLAMA_BASE_URL);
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

describe("loadEmbeddingModel", () => {
  const ollama = { OLLAMA_BASE_URL: "http://127.0.0.1:11434/api" };

  it("uses the Ollama model chosen in decision 010 by default", () => {
    expect(loadEmbeddingModel(ollama)).toEqual({
      provider: "ollama",
      baseUrl: ollama.OLLAMA_BASE_URL,
      model: "qwen3-embedding:0.6b",
      apiKey: undefined,
    });
  });

  it("reads another Ollama embedding model", () => {
    expect(loadEmbeddingModel({ ...ollama, OLLAMA_EMBEDDING_MODEL: "bge-m3" }).model).toBe(
      "bge-m3",
    );
  });

  it("reads a service of the OpenAI kind without the settings of Ollama, and with no key", () => {
    expect(
      loadEmbeddingModel({
        EMBEDDING_PROVIDER: "openai",
        EMBEDDING_BASE_URL: "http://127.0.0.1:8000/v1",
        EMBEDDING_MODEL: "text-embedding-3-small",
        EMBEDDING_API_KEY: "",
      }),
    ).toEqual({
      provider: "openai",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "text-embedding-3-small",
      apiKey: undefined,
    });
  });

  it("asks for the model of a service of the OpenAI kind, and refuses an unknown provider", () => {
    expect(() => loadEmbeddingModel({ EMBEDDING_PROVIDER: "openai" })).toThrow(/EMBEDDING_MODEL/);
    expect(() => loadEmbeddingModel({ EMBEDDING_PROVIDER: "other" })).toThrow(/EMBEDDING_PROVIDER/);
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

describe("loadPurgeDatabaseEnv", () => {
  it("returns the URL of the role of the purge, and refuses the owner of the database", () => {
    const env = {
      PURGE_DATABASE_URL: "postgresql://request_agent_purge:secret@127.0.0.1:5433/request_agent",
    };
    expect(loadPurgeDatabaseEnv(env)).toEqual(env);
    expect(() =>
      loadPurgeDatabaseEnv({
        PURGE_DATABASE_URL: "postgresql://request_agent:secret@127.0.0.1:5433/request_agent",
      }),
    ).toThrow(/request_agent_purge/);
  });
});

describe("loadSealer", () => {
  it("needs a secret of its own, long enough, and none is a choice", () => {
    expect(loadSealer({})).toBeUndefined();
    expect(loadSealer({ SETTINGS_SECRET: "" })).toBeUndefined();
    expect(loadSealer({ SETTINGS_SECRET: "s".repeat(32) })).toBeDefined();
    expect(() => loadSealer({ SETTINGS_SECRET: "s".repeat(31) })).toThrow(/SETTINGS_SECRET/);
    expect(() =>
      loadSealer({ SETTINGS_SECRET: "change-me-to-a-random-value-of-32-characters" }),
    ).toThrow(/the one of the example/);
  });
});
