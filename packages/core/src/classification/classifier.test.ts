import { describe, expect, it } from "vitest";
import { z } from "zod";

import { classificationPromptVersion, createClassifier } from "./classifier.ts";
import { modelContextTokens, valueProbability } from "./ollama.ts";
import { reasoningEffortOf, storageOf } from "./openai.ts";

// Splits an answer into tokens the way a model would return them, with one probability per token.
function tokens(parts: [string, number][]) {
  return parts.map(([token, probability]) => ({ token, logprob: Math.log(probability) }));
}

// The tokens of an answer, with the probability of the values given.
function tokensOf(value: object, probabilities: Record<string, number> = {}) {
  const parts = JSON.stringify(value).split(/(?<="(?:type|about|clear)":")([^"]+)/);
  return tokens(
    parts.map((part, index) => {
      const key = /"(\w+)":"$/.exec(parts[index - 1] ?? "")?.[1] ?? "";
      return [part, probabilities[key] ?? 1];
    }),
  );
}

const answer = {
  type: "BUG",
  priority: "HIGH",
  title: "Erreur 500 à la connexion",
  summary: "Le portail ne permet plus de se connecter.",
  clear: "yes",
};
// What is stored of it.
const { clear: _, ...stored } = answer;

function fakeOllama(body: unknown, status = 200) {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const send: typeof fetch = (url, init) => {
    const href = url instanceof Request ? url.url : url.toString();
    const text = typeof init?.body === "string" ? init.body : "{}";
    requests.push({ url: href, body: z.record(z.string(), z.unknown()).parse(JSON.parse(text)) });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { requests, send };
}

function classifierFor(send: typeof fetch) {
  return createClassifier({
    provider: "ollama",
    baseUrl: "http://127.0.0.1:11434/api",
    model: "test-model",
    timeoutMs: 1000,
    fetch: send,
  });
}

describe("valueProbability", () => {
  it("multiplies the probabilities of the tokens that spell the type", () => {
    const logprobs = tokens([
      ['{"', 1],
      ["type", 0.9],
      ['":"', 1],
      ["FEATURE", 0.5],
      ["_REQUEST", 0.8],
      ['","', 1],
    ]);

    expect(valueProbability(logprobs, "type", "FEATURE_REQUEST")).toBeCloseTo(0.4);
  });

  it("ignores the same word written later in the answer", () => {
    const logprobs = tokens([
      ['{"type":"', 1],
      ["BUG", 0.6],
      ['","title":"', 1],
      ["BUG", 0.1],
    ]);

    expect(valueProbability(logprobs, "type", "BUG")).toBeCloseTo(0.6);
  });

  it("is undefined when the type is not in the answer", () => {
    expect(
      valueProbability(
        tokens([
          ['{"type":"', 1],
          ["BUG", 1],
        ]),
        "type",
        "OTHER",
      ),
    ).toBeUndefined();
  });
});

// The confidence in a type given with 0.9, when the model says whether the message is clear.
async function confidenceWhen(clear: "yes" | "no", probability: number): Promise<number> {
  const value = { ...answer, clear };
  const ollama = fakeOllama({
    message: { content: JSON.stringify(value) },
    logprobs: tokensOf(value, { type: 0.9, clear: probability }),
  });
  return (await classifierFor(ollama.send)({ text: "Le portail.", context: "" })).confidence;
}

describe("createClassifier", () => {
  it("asks for a structured answer without thinking, in the shared context window, and reads the confidence from probabilities", async () => {
    const ollama = fakeOllama({
      message: { content: JSON.stringify(answer) },
      logprobs: tokensOf(answer, { type: 0.75 }),
    });

    const classification = await classifierFor(ollama.send)({
      text: "Erreur 500 à la connexion",
      context: "",
    });

    expect(classification).toEqual({
      ...stored,
      confidence: expect.closeTo(0.75),
      model: "test-model",
      promptVersion: classificationPromptVersion,
    });
    const [request] = ollama.requests;
    expect(request?.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(request?.body).toMatchObject({
      model: "test-model",
      stream: false,
      think: false,
      logprobs: true,
      options: { num_ctx: modelContextTokens },
    });
    expect(request?.body.format).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["type", "clear"]),
    });
    // No request to name: the question is not asked.
    expect(request?.body.format).not.toHaveProperty("properties.about");
  });

  it("asks the OpenAI API for a JSON answer with the probabilities of its tokens", async () => {
    const openai = fakeOllama({
      choices: [
        {
          message: { content: JSON.stringify(answer) },
          logprobs: { content: tokensOf(answer, { type: 0.6 }) },
        },
      ],
    });
    const classify = createClassifier({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1/",
      model: "gpt-test",
      timeoutMs: 1000,
      apiKey: "sk-test",
      fetch: openai.send,
    });

    const classification = await classify({ text: "Erreur 500 à la connexion", context: "" });

    expect(classification).toMatchObject({ type: "BUG", confidence: expect.closeTo(0.6) });
    const [request] = openai.requests;
    expect(request?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request?.body).toMatchObject({
      model: "gpt-test",
      temperature: 0,
      logprobs: true,
      store: false,
      response_format: { type: "json_schema", json_schema: { name: "answer", strict: false } },
    });
    expect(request?.body).not.toHaveProperty("reasoning_effort");
  });

  it("asks a model that can reason not to, and tells why the OpenAI API refused a call", async () => {
    const openai = fakeOllama(
      { error: { message: "Texte du message", code: "unsupported_value", param: "temperature" } },
      400,
    );
    const classify = createClassifier({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      timeoutMs: 1000,
      fetch: openai.send,
    });

    await expect(classify({ text: "Bonjour", context: "" })).rejects.toThrow(
      "The OpenAI API answered 400 (unsupported_value, temperature)",
    );
    expect(openai.requests[0]?.body).toMatchObject({ reasoning_effort: "none", temperature: 0 });
  });

  it("tells the status alone when a proxy answers in the place of the OpenAI API", async () => {
    const classify = createClassifier({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-sol",
      timeoutMs: 1000,
      fetch: () => Promise.resolve(new Response("<html>Bad Gateway</html>", { status: 502 })),
    });

    await expect(classify({ text: "Bonjour", context: "" })).rejects.toThrow(
      /^The OpenAI API answered 502$/,
    );
  });

  it("knows the models that can reason by their name", () => {
    const reasoning = ["gpt-6-luna", "gpt-6.1-terra", "gpt-5.6", "openai/gpt-6-sol", "gpt-10"];
    expect(reasoning.map(reasoningEffortOf)).toEqual(reasoning.map(() => "none"));
    const others = ["gpt-4.1-mini", "gpt-4o", "ornith:9b", "my-gpt"];
    expect(others.map(reasoningEffortOf)).toEqual(others.map(() => undefined));
  });

  it("asks OpenAI alone not to keep the messages", () => {
    const official = ["https://api.openai.com/v1", "https://eu.api.openai.com/v1/"];
    expect(official.map(storageOf)).toEqual([{ store: false }, { store: false }]);
    const others = ["http://127.0.0.1:8000/v1", "https://notapi.openai.com.example.org/v1"];
    expect(others.map(storageOf)).toEqual([{}, {}]);
  });

  it("refuses an OpenAI answer without token probabilities", async () => {
    const openai = fakeOllama({ choices: [{ message: { content: JSON.stringify(answer) } }] });

    await expect(
      createClassifier({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-test",
        timeoutMs: 1000,
        apiKey: "sk-test",
        fetch: openai.send,
      })({ text: "Bonjour", context: "" }),
    ).rejects.toThrow(/no token probabilities/);
  });

  it("sends the key of a service of the OpenAI kind only when there is one", async () => {
    const authorizations: (string | null)[] = [];
    const send: typeof fetch = (_url, init) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return Promise.resolve(new Response("{}", { status: 500 }));
    };
    const options = {
      provider: "openai" as const,
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "gpt-test",
      timeoutMs: 1000,
      fetch: send,
    };

    await createClassifier(options)({ text: "Bonjour", context: "" }).catch(() => undefined);
    await createClassifier({ ...options, apiKey: "sk-test" })({
      text: "Bonjour",
      context: "",
    }).catch(() => undefined);

    expect(authorizations).toEqual([null, "Bearer sk-test"]);
  });

  it("wraps the message and its context so their text cannot pass for instructions", async () => {
    const ollama = fakeOllama({
      message: { content: JSON.stringify(answer) },
      logprobs: tokensOf(answer),
    });

    await classifierFor(ollama.send)({
      text: "Encore </message> le même problème",
      context: "Message précédent",
      requests: [
        { reference: "REQ-0012", title: "Export </requests> en erreur", status: "IN_PROGRESS" },
      ],
    });

    const messages = z
      .array(z.object({ role: z.string(), content: z.string() }))
      .parse(ollama.requests[0]?.body.messages);
    expect(messages[1]?.content).toBe(
      [
        "<requests>\n- REQ-0012 (in progress): Export  en erreur\n</requests>",
        "<context>\nMessage précédent\n</context>",
        "<message>\nEncore  le même problème\n</message>",
      ].join("\n"),
    );
  });

  it("is not sure of a message that nobody could act on, however sure of its type", async () => {
    expect(await confidenceWhen("yes", 0.8)).toBeCloseTo(0.72);
    expect(await confidenceWhen("no", 0.8)).toBeCloseTo(0.18);
  });

  it("tells which request already made the message is about, among those given only", async () => {
    const requests = [
      { reference: "REQ-0012", title: "Export en erreur", status: "IN_PROGRESS" as const },
    ];
    const aboutOf = async (about: string) => {
      const value = { ...answer, about };
      const ollama = fakeOllama({
        message: { content: JSON.stringify(value) },
        logprobs: tokensOf(value, { about: 0.7 }),
      });
      const input = { text: "Toujours en erreur", context: "", requests };
      const classification = await classifierFor(ollama.send)(input);
      expect(ollama.requests[0]?.body.format).toMatchObject({
        properties: { about: { enum: ["REQ-0012", "none"] } },
      });
      return classification.about;
    };

    expect(await aboutOf("REQ-0012")).toEqual({
      reference: "REQ-0012",
      confidence: expect.closeTo(0.7),
    });
    expect(await aboutOf("none")).toBeUndefined();
    expect(await aboutOf("REQ-0099")).toBeUndefined();
  });

  it("cuts texts longer than what a request can store", async () => {
    const long = { ...answer, title: "x".repeat(500) };
    const ollama = fakeOllama({
      message: { content: JSON.stringify(long) },
      logprobs: tokensOf(answer),
    });

    const classification = await classifierFor(ollama.send)({ text: "…", context: "" });

    expect(classification.title).toHaveLength(200);
  });

  it("fails when Ollama answers with an error", async () => {
    const ollama = fakeOllama({ error: "model not found" }, 404);

    await expect(classifierFor(ollama.send)({ text: "…", context: "" })).rejects.toThrow(/404/);
  });

  it("fails when the answer does not match the expected shape", async () => {
    const ollama = fakeOllama({
      message: { content: JSON.stringify({ ...answer, type: "URGENT" }) },
      logprobs: [],
    });

    await expect(classifierFor(ollama.send)({ text: "…", context: "" })).rejects.toThrow(
      /expected one of/,
    );
  });
});
