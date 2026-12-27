import { z } from "zod";

import { ollamaHeaders, type Logprobs } from "./ollama.ts";
import { patientFetch } from "./patient-fetch.ts";

export interface OpenAIOptions {
  // OpenAI API endpoint, such as https://api.openai.com/v1, or any API that follows it.
  baseUrl: string;
  model: string;
  timeoutMs: number;
  // Left out for a server that asks for none, such as one on the network of the company.
  apiKey?: string;
  fetch?: typeof fetch;
}

export const defaultOpenAIBaseUrl = "https://api.openai.com/v1";

// The models of OpenAI that can reason before they answer. KIRA asks them not to: they then accept a
// temperature, give the probabilities the confidence is read from, and use the tools of the agent
// through Chat Completions, which they refuse otherwise. Those that always reason, such as gpt-6.2-sol,
// give no probability: KIRA cannot use them.
const reasoningModel = /(^|\/)gpt-(5\.\d|[6-9]|\d{2})/;

// What to send as `reasoning_effort`, or undefined for a model that refuses the setting, such as
// gpt-4.1-mini.
export function reasoningEffortOf(model: string): "none" | undefined {
  return reasoningModel.test(model) ? "none" : undefined;
}

// What tells OpenAI not to keep the messages in the logs of the project, whatever the settings of its
// account. Its API keeps them otherwise when these settings say so. Another service may refuse a
// field it does not know: it gets none.
export function storageOf(baseUrl: string): { store?: false } {
  const { hostname } = new URL(baseUrl);
  return /(^|\.)api\.openai\.com$/.test(hostname) ? { store: false } : {};
}

// Why the service refused a call, without the texts it may quote.
const refusalSchema = z.object({
  error: z.object({ code: z.string().nullish(), param: z.string().nullish() }),
});

async function refusalOf(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  const { code, param } = refusalSchema.safeParse(body).data?.error ?? {};
  const details = [code, param].filter((detail) => detail != null && detail !== "");
  return details.length === 0 ? "" : ` (${details.join(", ")})`;
}

const responseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string() }),
        logprobs: z
          .object({
            content: z.array(z.object({ token: z.string(), logprob: z.number() })).nullish(),
          })
          .nullish(),
      }),
    )
    .min(1),
});

// Asks the model for an answer that follows a JSON schema, with the probabilities of its tokens,
// through the documented Chat Completions API. The schema is not strict: strict mode would require
// every object of it to forbid extra properties, which the schemas of the classifier do not state.
export async function askOpenAI(
  options: OpenAIOptions,
  request: { system: string; user: string; format: unknown },
): Promise<{ content: string; logprobs: Logprobs }> {
  const send = options.fetch ?? patientFetch;
  const response = await send(`${options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: ollamaHeaders(options.apiKey),
    signal: AbortSignal.timeout(options.timeoutMs),
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
      reasoning_effort: reasoningEffortOf(options.model),
      ...storageOf(options.baseUrl),
      logprobs: true,
      response_format: {
        type: "json_schema",
        json_schema: { name: "answer", schema: request.format, strict: false },
      },
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
    }),
  });
  if (!response.ok) {
    throw new Error(`The OpenAI API answered ${response.status}${await refusalOf(response)}`);
  }
  const [choice] = responseSchema.parse(await response.json()).choices;
  if (choice === undefined) {
    throw new Error("The OpenAI API returned no answer");
  }
  return { content: choice.message.content, logprobs: choice.logprobs?.content ?? [] };
}
