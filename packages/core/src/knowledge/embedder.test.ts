import { describe, expect, it } from "vitest";
import { z } from "zod";

import { embeddingDimensions } from "../db/schema.ts";
import { createEmbedder, createOllamaEmbedder, createOpenAIEmbedder } from "./embedder.ts";

const requestSchema = z.object({ model: z.string(), input: z.array(z.string()) });

function fakeOllama(vectors: number[][], status = 200) {
  const requests: { url: string; body: z.infer<typeof requestSchema> }[] = [];
  const send: typeof fetch = (url, init) => {
    const href = url instanceof Request ? url.url : url.toString();
    const text = typeof init?.body === "string" ? init.body : "{}";
    requests.push({ url: href, body: requestSchema.parse(JSON.parse(text)) });
    return Promise.resolve(new Response(JSON.stringify({ embeddings: vectors }), { status }));
  };
  return { requests, send };
}

const vector = Array.from({ length: embeddingDimensions }, () => 0.01);

function embedderFor(model: string, send: typeof fetch) {
  return createOllamaEmbedder({
    baseUrl: "http://127.0.0.1:11434/api",
    model,
    timeoutMs: 1000,
    fetch: send,
  });
}

describe("createOllamaEmbedder", () => {
  it("embeds articles as they are, and tells a Qwen3 model what a question looks for", async () => {
    const ollama = fakeOllama([vector]);
    const embedder = embedderFor("qwen3-embedding:0.6b", ollama.send);

    expect(await embedder.embed(["Factures\nLes factures sont en ligne."], "document")).toEqual([
      vector,
    ]);
    await embedder.embed(["Où sont mes factures ?"], "query");

    expect(ollama.requests[0]).toEqual({
      url: "http://127.0.0.1:11434/api/embed",
      body: { model: "qwen3-embedding:0.6b", input: ["Factures\nLes factures sont en ligne."] },
    });
    expect(ollama.requests[1]?.body.input[0]).toMatch(
      /^Instruct: .*help article.*\nQuery: Où sont mes factures \?$/,
    );
  });

  it("sends questions as they are to other models", async () => {
    const ollama = fakeOllama([vector]);

    await embedderFor("bge-m3", ollama.send).embed(["Où sont mes factures ?"], "query");

    expect(ollama.requests[0]?.body.input).toEqual(["Où sont mes factures ?"]);
  });

  it("refuses vectors of another size, which the database cannot compare", async () => {
    const embedder = embedderFor("other-model", fakeOllama([[0.1, 0.2]]).send);

    await expect(embedder.embed(["Texte"], "document")).rejects.toThrow(/1024 numbers/);
  });

  it("refuses an answer that misses a text", async () => {
    const embedder = embedderFor("qwen3-embedding:0.6b", fakeOllama([vector]).send);

    await expect(embedder.embed(["Un", "Deux"], "document")).rejects.toThrow(/one vector/);
  });

  it("reports an error of Ollama", async () => {
    const embedder = embedderFor("missing-model", fakeOllama([], 404).send);

    await expect(embedder.embed(["Texte"], "document")).rejects.toThrow("Ollama answered 404");
  });
});

function fakeApi(vectors: number[][], status = 200) {
  const requests: { url: string; authorization: string | null; body: Record<string, unknown> }[] =
    [];
  const send: typeof fetch = (url, init) => {
    requests.push({
      url: url instanceof Request ? url.url : url.toString(),
      authorization: new Headers(init?.headers).get("authorization"),
      body: z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}")),
    });
    // Returned out of order: the index says which text each vector belongs to.
    const data = vectors.map((embedding, index) => ({ index, embedding })).toReversed();
    return Promise.resolve(new Response(JSON.stringify({ data }), { status }));
  };
  return { requests, send };
}

describe("createOpenAIEmbedder", () => {
  const options = { baseUrl: "http://127.0.0.1:8000/v1/", model: "text-embedding-3-small" };

  it("asks /embeddings for the size the database stores, and sends the key only when there is one", async () => {
    const api = fakeApi([vector]);

    await createOpenAIEmbedder({ ...options, timeoutMs: 1000, fetch: api.send }).embed(
      ["Factures"],
      "document",
    );
    await createOpenAIEmbedder({
      ...options,
      timeoutMs: 1000,
      apiKey: "sk-test",
      fetch: api.send,
    }).embed(["Factures"], "document");

    expect(api.requests[0]).toEqual({
      url: "http://127.0.0.1:8000/v1/embeddings",
      authorization: null,
      body: {
        model: "text-embedding-3-small",
        input: ["Factures"],
        dimensions: embeddingDimensions,
      },
    });
    expect(api.requests[1]?.authorization).toBe("Bearer sk-test");
  });

  it("returns the vectors in the order of the texts, whatever the order of the answer", async () => {
    const other = Array.from({ length: embeddingDimensions }, () => 0.02);
    const api = fakeApi([vector, other]);

    expect(
      await createOpenAIEmbedder({ ...options, timeoutMs: 1000, fetch: api.send }).embed(
        ["a", "b"],
        "document",
      ),
    ).toEqual([vector, other]);
  });

  it("refuses an error, and vectors of another size", async () => {
    await expect(
      createOpenAIEmbedder({
        ...options,
        timeoutMs: 1000,
        fetch: fakeApi([vector], 403).send,
      }).embed(["a"], "query"),
    ).rejects.toThrow(/403/);
    await expect(
      createOpenAIEmbedder({
        ...options,
        timeoutMs: 1000,
        fetch: fakeApi([[0.1, 0.2]]).send,
      }).embed(["a"], "query"),
    ).rejects.toThrow(/1024 numbers/);
  });
});

describe("createEmbedder", () => {
  it("builds the embedder of the service named in the settings", async () => {
    const api = fakeOllama([vector]);
    const ollama = createEmbedder(
      { provider: "ollama", baseUrl: "http://o/api", model: "bge-m3", apiKey: undefined },
      { timeoutMs: 1000, fetch: api.send },
    );
    await ollama.embed(["a"], "document");
    const other = createEmbedder(
      { provider: "openai", baseUrl: "http://x/v1", model: "m", apiKey: undefined },
      { timeoutMs: 1000, fetch: api.send },
    );

    expect(api.requests[0]?.url).toBe("http://o/api/embed");
    expect(other.model).toBe("m");
  });
});
