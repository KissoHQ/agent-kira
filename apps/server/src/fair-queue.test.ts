import { describe, expect, it } from "vitest";

import { createFairQueue, type Task } from "./fair-queue.ts";

function recordingQueue() {
  const ran: string[] = [];
  const errors: unknown[] = [];
  const queue = createFairQueue({ onError: (error) => errors.push(error), errorDelayMs: 1 });
  const note =
    (name: string): Task =>
    () => {
      ran.push(name);
      return Promise.resolve(undefined);
    };
  return { queue, ran, errors, note };
}

describe("createFairQueue", () => {
  it("gives each sender their turn, and keeps the order of each one", async () => {
    const { queue, ran, note } = recordingQueue();

    for (const name of ["paul 1", "paul 2", "paul 3", "anna 1", "anna 2"]) {
      queue.push({ lane: "known", sender: name.slice(0, 4) }, note(name));
    }
    await queue.idle();

    expect(ran).toEqual(["paul 1", "anna 1", "paul 2", "anna 2", "paul 3"]);
  });

  it("never makes a lane wait for another one, and runs one task at a time in each", async () => {
    const { queue, ran, note } = recordingQueue();
    const longTask = Promise.withResolvers<undefined>();

    queue.push({ lane: "unknown", sender: "stranger" }, () => longTask.promise);
    queue.push({ lane: "unknown", sender: "other" }, note("other stranger"));
    queue.push({ lane: "known", sender: "paul" }, note("paul"));
    await expect.poll(() => ran).toEqual(["paul"]);
    longTask.resolve(undefined);
    await queue.idle();

    expect(ran).toEqual(["paul", "other stranger"]);
  });

  it("runs a task again after the time it asks for, before the next ones of its sender only", async () => {
    const { queue, ran, note } = recordingQueue();
    let attempts = 0;

    queue.push({ lane: "known", sender: "paul" }, () => {
      attempts += 1;
      ran.push(`paul 1, attempt ${attempts}`);
      return Promise.resolve(attempts < 3 ? 1 : undefined);
    });
    queue.push({ lane: "known", sender: "paul" }, note("paul 2"));
    queue.push({ lane: "known", sender: "anna" }, note("anna"));
    await queue.idle();

    expect(ran).toEqual([
      "paul 1, attempt 1",
      "anna",
      "paul 1, attempt 2",
      "paul 1, attempt 3",
      "paul 2",
    ]);
  });

  it("reports a task that fails, and runs it again until it is done", async () => {
    const { queue, ran, errors } = recordingQueue();

    queue.push({ lane: "known", sender: "paul" }, () => {
      ran.push("attempt");
      return ran.length < 3 ? Promise.reject(new Error("broken")) : Promise.resolve(undefined);
    });
    await queue.idle();

    expect(ran).toHaveLength(3);
    expect(errors).toEqual([new Error("broken"), new Error("broken")]);
  });

  it("runs as many tasks together as the lane allows, one for each sender", async () => {
    const queue = createFairQueue({ onError: () => {}, errorDelayMs: 1, widths: { answers: 2 } });
    const started: string[] = [];
    const ends = new Map<string, () => void>();
    for (const name of ["paul 1", "paul 2", "anna 1", "alice 1"]) {
      queue.push({ lane: "answers", sender: name.split(" ")[0] ?? "" }, async () => {
        started.push(name);
        await new Promise<void>((resolve) => {
          ends.set(name, resolve);
        });
        return undefined;
      });
    }
    await expect.poll(() => started).toEqual(["paul 1", "anna 1"]);

    ends.get("anna 1")?.();
    await expect.poll(() => started).toEqual(["paul 1", "anna 1", "alice 1"]);
    ends.get("alice 1")?.();
    ends.get("paul 1")?.();
    await expect.poll(() => started.at(-1)).toBe("paul 2");
    ends.get("paul 2")?.();
    await queue.idle();
  });

  it("is idle at once when nothing waits", async () => {
    await expect(recordingQueue().queue.idle()).resolves.toBeUndefined();
  });

  it("ends the task in progress when it stops, and starts no other one", async () => {
    const { queue, ran, note } = recordingQueue();
    const sending = Promise.withResolvers<undefined>();
    queue.push({ lane: "answers", sender: "paul" }, () => sending.promise);
    queue.push({ lane: "answers", sender: "anna" }, note("anna"));
    let isStopped = false;

    async function stop() {
      await queue.stop();
      isStopped = true;
    }
    const stopping = stop();
    queue.push({ lane: "known", sender: "alice" }, note("alice"));
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(isStopped).toBe(false);
    sending.resolve(undefined);
    await stopping;

    expect(ran).toEqual([]);
  });
});
