import type { AgentTurnReply } from "@request-agent/core";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { streamedReply } from "./streamed-reply.ts";

const heartbeatMs = 1000;

describe("streamedReply", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives a sign of life while the turn runs, then why it failed", async () => {
    const turn = Promise.withResolvers<AgentTurnReply>();
    const body = streamedReply(turn.promise, heartbeatMs).text();

    await vi.advanceTimersByTimeAsync(2 * heartbeatMs);
    turn.reject(new Error("The model is down"));

    expect(await body).toBe('   {"error":"The model is down"}');
  });

  it("writes nothing more once the server left", async () => {
    const turn = Promise.withResolvers<AgentTurnReply>();
    const response = streamedReply(turn.promise, heartbeatMs);

    await response.body?.cancel();

    // Neither a sign of life, which would fail alone and stop the agent, nor the result.
    expect(vi.getTimerCount()).toBe(0);
    turn.resolve({ error: "Too late" });
    await vi.advanceTimersByTimeAsync(2 * heartbeatMs);
  });
});
