import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createOllamaEmbedder, createOpenAIEmbedder } from "../knowledge/embedder.ts";
import { askOllama } from "./ollama.ts";
import { askOpenAI } from "./openai.ts";
import { patientFetch } from "./patient-fetch.ts";

let server: Server | undefined;

async function serve(answer: RequestListener): Promise<string> {
  const started = createServer(answer);
  server = started;
  await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a server on a port has this form
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}/api`;
}

afterEach(() => {
  vi.unstubAllGlobals();
  server?.closeAllConnections();
  server?.close();
});

describe("patientFetch", () => {
  it("sends the method, the headers and the text, and gives the answer", async () => {
    const url = await serve((request, response) => {
      const parts: Buffer[] = [];
      request.on("data", (part: Buffer) => parts.push(part));
      request.on("end", () => {
        response.writeHead(201, { "content-type": "application/json" });
        const text = Buffer.concat(parts).toString();
        const { authorization } = request.headers;
        response.end(JSON.stringify([request.method, request.url, authorization, text]));
      });
    });

    const response = await patientFetch(`${url}/chat`, {
      method: "POST",
      headers: { authorization: "Bearer k" },
      body: "é",
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual(["POST", "/api/chat", "Bearer k", "é"]);
  });

  it("gives an answer without a body, and an error of the server", async () => {
    const statuses = [204, 503];
    const url = await serve((_request, response) => {
      response.writeHead(statuses.shift() ?? 500).end();
    });

    expect((await patientFetch(url)).status).toBe(204);
    expect(await patientFetch(url)).toMatchObject({ status: 503, ok: false });
  });

  it("stops at the time limit of the call, before the answer or in the middle of it", async () => {
    const url = await serve((request, response) => {
      if (request.url === "/api/started") {
        response.write("{");
      }
    });
    const late = { signal: AbortSignal.timeout(200) };

    await expect(patientFetch(url, late)).rejects.toMatchObject({ name: "TimeoutError" });
    // Stopped once the answer has started, however slow this machine is.
    const limit = new AbortController();
    const started = await patientFetch(`${url}/started`, { signal: limit.signal });
    limit.abort();
    await expect(started.json()).rejects.toThrow("aborted");
  });

  it("fails, without stopping the process, on an answer it cannot give", async () => {
    const statuses = [999, 308];
    const url = await serve((_request, response) => {
      response.writeHead(statuses.shift() ?? 500, { location: "http://127.0.0.1:9/" }).end();
    });

    await expect(patientFetch(url)).rejects.toThrow(RangeError);
    await expect(patientFetch(url)).rejects.toThrow("The service moved (308)");
  });

  it("speaks TLS to an https address", async () => {
    const url = await serve(() => undefined);

    // This server does not: with plain HTTP, the call would wait for its answer.
    await expect(patientFetch(url.replace("http:", "https:"))).rejects.toMatchObject({
      code: "EPROTO",
    });
  });

  it("carries every call to a service that runs a model", async () => {
    const url = await serve((_request, response) => {
      response.setHeader("content-type", "application/json").end("{}");
    });
    const paths: string[] = [];
    server?.on("request", (request: IncomingMessage) => paths.push(request.url ?? ""));
    vi.stubGlobal("fetch", () => Promise.reject(new Error("The fetch of Node.js was called")));
    const service = { baseUrl: url, model: "m", timeoutMs: 5000 };
    const prompt = { system: "s", user: "u", format: {} };

    // The answers are empty: only the address each call reached matters here.
    await Promise.allSettled([
      askOllama(service, prompt),
      askOpenAI(service, prompt),
      createOllamaEmbedder(service).embed(["Factures"], "query"),
      createOpenAIEmbedder(service).embed(["Factures"], "query"),
    ]);

    expect(paths.toSorted()).toEqual([
      "/api/chat",
      "/api/chat/completions",
      "/api/embed",
      "/api/embeddings",
    ]);
  });

  it("fails when nothing listens", async () => {
    const url = await serve(() => undefined);
    await new Promise((resolve) => server?.close(resolve));

    await expect(patientFetch(url)).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});
