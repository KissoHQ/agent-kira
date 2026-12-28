import {
  type ChatModel,
  type Database,
  describeError,
  loadEmbeddingModel,
  type ModelEnd,
  type ModelUse,
  patientFetch,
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

// What the service tells about the end of this model. Services of the OpenAI kind give the day in
// `shutdown_date`, in the list of their models (GET /models). A model of Ollama runs on a machine of the
// team: nobody stops it.
export async function findModelEnd(
  { provider, baseUrl, model, apiKey }: ChatModel,
  send: typeof fetch = patientFetch,
): Promise<ModelEnd> {
  if (provider === "ollama") {
    return { endsOn: null };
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
  return { endsOn: announcedEnd.parse(listed).shutdown_date };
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
      const found = await findModelEnd(models[use], options.fetch).catch((error: unknown) => {
        logger.warn("The end date of a model could not be read", {
          model,
          error: describeError(error),
        });
        return undefined;
      });
      await saveModelEnd(db, use, model, found);
      return found !== undefined;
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

// Starts the checks for the models of the settings. The server works without them: a setting that is
// missing is only told.
export async function startModelWatch(
  options: Omit<ModelEndsOptions, "db" | "models"> & { chatModel: ChatModel; db: () => Database },
): Promise<void> {
  const { chatModel, db, ...rest } = options;
  try {
    const models = { CHAT: chatModel, EMBEDDING: loadEmbeddingModel() };
    await watchModelEnds({ ...rest, db: db(), models });
  } catch (error) {
    rest.logger.warn("The end dates of the models are not watched", {
      error: describeError(error),
    });
  }
}
