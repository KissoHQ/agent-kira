import { type ChatModel, modelEnds } from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { failingWhen } from "../test/failing-database.ts";
import type { Logger } from "./logger.ts";
import { checkModelEnds, findModelEnd, startModelWatch, watchModelEnds } from "./model-ends.ts";

const getDatabase = useTestDatabase();
const getServerDatabase = useServerTestDatabase();

const chat: ChatModel = {
  provider: "openai",
  baseUrl: "https://api.openai.com/v1/",
  model: "gpt-old",
  apiKey: "sk-test",
};
const embedding: ChatModel = { ...chat, model: "embedding-new" };
const local: ChatModel = { ...chat, provider: "ollama", model: "ornith:9b" };

// What the service answers to GET /models.
const listed = {
  object: "list",
  data: [
    { id: "gpt-old-2025-04-14", shutdown_date: "2030-01-01" },
    { id: "gpt-old", shutdown_date: "2027-01-14" },
    { id: "embedding-new", shutdown_date: null },
    { id: "gpt-other" },
  ],
};
const answers =
  (body: unknown, status = 200): typeof fetch =>
  () =>
    Promise.resolve(Response.json(body, { status }));

const saved = async () =>
  (await getDatabase().select().from(modelEnds).orderBy(modelEnds.use)).map(
    ({ use, model, endsOn }) => ({ use, model, endsOn }),
  );

describe("findModelEnd", () => {
  it("reads the day the service announced, with the key", async () => {
    const asked: unknown[] = [];
    const send: typeof fetch = (url, init) => {
      asked.push(url, new Headers(init?.headers).get("authorization"));
      return answers(listed)(url, init);
    };

    expect(await findModelEnd(chat, send)).toEqual({ endsOn: "2027-01-14" });
    expect(asked).toEqual(["https://api.openai.com/v1/models", "Bearer sk-test"]);
  });

  it("reads no day when the service announced none, or does not tell it", async () => {
    const other = { ...chat, model: "gpt-other" };
    expect(await findModelEnd(embedding, answers(listed))).toEqual({ endsOn: null });
    expect(await findModelEnd(other, answers(listed))).toEqual({ endsOn: undefined });
  });

  it("asks nothing for a model of Ollama, which runs on a machine of the team", async () => {
    const send = vi.fn<typeof fetch>();

    expect(await findModelEnd(local, send)).toEqual({ endsOn: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("fails rather than answer that there is no end, when the service cannot tell", async () => {
    await expect(findModelEnd(chat, answers({}, 503))).rejects.toThrow("answered 503");
    await expect(findModelEnd(chat, answers({ data: [] }))).rejects.toThrow("gpt-old");
    await expect(
      findModelEnd(chat, answers({ data: [{ id: "gpt-old", shutdown_date: "soon" }] })),
    ).rejects.toThrow("shutdown_date");
  });
});

describe("checkModelEnds", () => {
  it("keeps the end of both models, and what it knows when the service is down", async () => {
    const logger = { warn: vi.fn<Logger["warn"]>() };
    const options = {
      db: getServerDatabase(),
      models: { CHAT: chat, EMBEDDING: embedding },
      logger,
    };
    const known = [
      { use: "CHAT", model: "gpt-old", endsOn: "2027-01-14" },
      { use: "EMBEDDING", model: "embedding-new", endsOn: null },
    ];

    expect(await checkModelEnds({ ...options, fetch: answers(listed) })).toBe(true);
    expect(await saved()).toEqual(known);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(await checkModelEnds({ ...options, fetch: answers({}, 503) })).toBe(false);
    expect(await saved()).toEqual(known);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe("checkModelEnds without the database", () => {
  it("tells it, so the check is made again soon, and gives each call a time limit", async () => {
    const logger = { warn: vi.fn<Logger["warn"]>() };
    const signals: unknown[] = [];

    const known = await checkModelEnds({
      db: failingWhen(getServerDatabase(), "insert", () => true),
      models: { CHAT: chat, EMBEDDING: embedding },
      logger,
      fetch: (url, init) => {
        signals.push(init?.signal);
        return answers(listed)(url, init);
      },
    });

    expect(known).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "The end date of a model could not be kept",
      expect.objectContaining({ model: "gpt-old" }),
    );
    expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
  });
});

describe("startModelWatch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("checks the models of the settings, and only tells a setting that is missing", async () => {
    const logger = { warn: vi.fn<Logger["warn"]>() };
    const start = () =>
      startModelWatch({
        chatModel: chat,
        db: getServerDatabase,
        logger,
        fetch: answers(listed),
      });
    vi.stubEnv("EMBEDDING_PROVIDER", "openai");
    vi.stubEnv("EMBEDDING_MODEL", "embedding-new");

    await start();
    expect(await saved()).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();

    vi.stubEnv("EMBEDDING_MODEL", "");
    await start();
    expect(logger.warn).toHaveBeenCalledWith(
      "The end dates of the models are not watched",
      expect.anything(),
    );
  });
});

describe("watchModelEnds", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks again after an hour when it failed, then once a day", async () => {
    let status = 503;
    const send = vi.fn<typeof fetch>((...asked) => answers(listed, status)(...asked));
    const hour = 60 * 60 * 1000;
    // The database starts short timers of its own: only the long ones are those of the checks.
    const timers = vi.spyOn(globalThis, "setTimeout");
    const nextChecks = () => timers.mock.calls.filter(([, ms = 0]) => ms >= hour);

    await watchModelEnds({
      db: getServerDatabase(),
      models: { CHAT: chat, EMBEDDING: local },
      logger: { warn: vi.fn<Logger["warn"]>() },
      fetch: send,
    });
    expect(nextChecks().map(([, ms]) => ms)).toEqual([hour]);

    status = 200;
    nextChecks()[0]?.[0]();
    await vi.waitFor(() => expect(nextChecks()).toHaveLength(2));
    expect(nextChecks()[1]?.[1]).toBe(24 * hour);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
