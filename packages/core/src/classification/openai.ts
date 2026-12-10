import { z } from "zod";

import { ollamaHeaders, type Logprobs } from "./ollama.ts";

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
  const send = options.fetch ?? fetch;
  const response = await send(`${options.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: ollamaHeaders(options.apiKey),
    signal: AbortSignal.timeout(options.timeoutMs),
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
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
    throw new Error(`The OpenAI API answered ${response.status}`);
  }
  const [choice] = responseSchema.parse(await response.json()).choices;
  if (choice === undefined) {
    throw new Error("The OpenAI API returned no answer");
  }
  return { content: choice.message.content, logprobs: choice.logprobs?.content ?? [] };
}
