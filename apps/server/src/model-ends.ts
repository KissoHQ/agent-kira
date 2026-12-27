import {
  type ChatModel,
  type Database,
  describeError,
  type ModelUse,
  saveModelEnd,
} from "@request-agent/core";
import { z } from "zod";

import type { Logger } from "./logger.ts";

const dayMs = 24 * 60 * 60 * 1000;
// A check that failed is made again sooner: the end of a model is only told on its last three days.
const retryMs = 60 * 60 * 1000;
const checkTimeoutMs = 10_000;

const modelList = z.object({ data: z.array(z.looseObject({ id: z.string() })) });
const announcedEnd = z.object({ shutdown_date: z.iso.date().nullish() });

// The day the service will stop this model, or null when it announced none. Services of the OpenAI
// kind give it in `shutdown_date`, in the list of their models (GET /models). A model of Ollama runs on
// a machine of the team: nobody stops it.
export async function findModelEnd(
  { provider, baseUrl, model, apiKey }: ChatModel,
  send: typeof fetch = fetch,
): Promise<string | null> {
  if (provider === "ollama") {
    return null;
  }
  const response = await send(`${baseUrl.replace(/\/$/, "")}/models`, {
    headers: apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(checkTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`The list of the models answered ${response.status}`);
  }
  const listed = modelList.parse(await response.json()).data.find(({ id }) => id === model);
  if (listed === undefined) {
    throw new Error(`The service does not list the model ${model}`);
  }
  return announcedEnd.parse(listed).shutdown_date ?? null;
}

export interface ModelEndsOptions {
  db: Database;
  models: Record<ModelUse, ChatModel>;
  logger: Pick<Logger, "warn">;
  fetch?: typeof fetch;
}

// Asks once for each model in use, and keeps the answers for the web interface. False when one of them
// could not be known.
export async function checkModelEnds(options: ModelEndsOptions): Promise<boolean> {
  const { db, models, logger } = options;
  const check = async (use: ModelUse) => {
    const { model } = models[use];
    try {
      const endsOn = await findModelEnd(models[use], options.fetch).catch((error: unknown) => {
        logger.warn("The end date of a model could not be read", {
          model,
          error: describeError(error),
        });
        return undefined;
      });
      await saveModelEnd(db, use, model, endsOn);
      return endsOn !== undefined;
    } catch (error) {
      logger.warn("The end date of a model could not be kept", {
        model,
        error: describeError(error),
      });
      return false;
    }
  };
  const known = await Promise.all([check("CHAT"), check("EMBEDDING")]);
  return known.every(Boolean);
}

// Checks now, then every day. It never keeps the process running by itself.
export async function watchModelEnds(options: ModelEndsOptions): Promise<void> {
  const known = await checkModelEnds(options);
  setTimeout(() => void watchModelEnds(options), known ? dayMs : retryMs).unref();
}
