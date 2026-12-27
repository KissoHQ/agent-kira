import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

// The services that run a model, Ollama and one of the OpenAI kind, played on this machine for the
// tests: they answer "Bonjour" and keep what they receive.

export interface ServiceCall {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

export interface ModelService {
  url: string;
  // The calls received since the start of the service, the oldest first.
  calls: ServiceCall[];
  stop: () => Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const usage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 };

const ollamaAnswer = {
  model: "ornith:9b",
  created_at: "2026-12-27T10:00:00Z",
  message: { role: "assistant", content: "Bonjour" },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 12,
  eval_count: 3,
};

// The answer of a service of the OpenAI kind, streamed: the tokens come last, only when asked for.
function streamedAnswer(asksForUsage: boolean): string {
  const events: object[] = [
    { choices: [{ delta: { role: "assistant", content: "Bonjour" }, finish_reason: "stop" }] },
    ...(asksForUsage ? [{ choices: [], usage }] : []),
  ];
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
}

const asksForUsage = ({ stream_options: options }: Record<string, unknown>) =>
  typeof options === "object" &&
  options !== null &&
  "include_usage" in options &&
  options.include_usage === true;

function answerTo({ path, body }: ServiceCall): { type: string; text: string } {
  if (path === "/api/chat") {
    return { type: "application/x-ndjson", text: `${JSON.stringify(ollamaAnswer)}\n` };
  }
  return { type: "text/event-stream", text: streamedAnswer(asksForUsage(body)) };
}

export async function startModelService(): Promise<ModelService> {
  const calls: ServiceCall[] = [];
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const { authorization } = request.headers;
    const call = { path: request.url ?? "", authorization, body: await readBody(request) };
    calls.push(call);
    const { type, text } = answerTo(call);
    response.setHeader("content-type", type);
    response.end(text);
  };
  const server = createServer((request, response) => {
    void answer(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The service of the tests has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    stop: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
