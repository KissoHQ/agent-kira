import { describe, expect, it } from "vitest";

import { createShutdown } from "./shutdown.ts";

describe("createShutdown", () => {
  it("stops everything at once, and waits for the work in progress", async () => {
    const shutdown = createShutdown({ timeoutMs: 5000, onError: () => {} });
    const sending = Promise.withResolvers<void>();
    const stopped: string[] = [];
    shutdown.onStop(async () => {
      await sending.promise;
      stopped.push("answers");
    });
    shutdown.onStop(() => {
      stopped.push("mailbox");
      return Promise.resolve();
    });

    const stopping = shutdown.stop();
    await expect.poll(() => stopped).toEqual(["mailbox"]);
    shutdown.onStop(() => {
      stopped.push("a channel still starting");
      return Promise.resolve();
    });
    sending.resolve();

    expect(await stopping).toBe(true);
    expect(stopped).toEqual(["mailbox", "a channel still starting", "answers"]);
  });

  it("does not wait forever, nor for what failed to stop", async () => {
    const errors: unknown[] = [];
    const shutdown = createShutdown({ timeoutMs: 20, onError: (error) => errors.push(error) });
    shutdown.onStop(() => Promise.reject(new Error("The mail server is gone")));
    shutdown.onStop(() => new Promise(() => {}));

    expect(await shutdown.stop()).toBe(false);
    expect(errors).toEqual([new Error("The mail server is gone")]);
  });
});
