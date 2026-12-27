import { expect, it } from "vitest";

import { createAgentTurns } from "./agent-turns.ts";

it("runs one message of known people and one of strangers at a time, a failed one included", async () => {
  const inTurn = createAgentTurns();
  const started: string[] = [];
  const first = Promise.withResolvers<string>();
  const run = (name: string, isKnown: boolean, end: () => Promise<string>) =>
    inTurn(isKnown, () => {
      started.push(name);
      return end();
    });

  const slow = run("stranger by email", false, () => first.promise);
  const next = run("stranger by widget", false, () => Promise.resolve("next"));
  expect(await run("known by Slack", true, () => Promise.resolve("known"))).toBe("known");
  expect(started).toEqual(["stranger by email", "known by Slack"]);

  first.reject(new Error("The model is down"));
  await expect(slow).rejects.toThrow("The model is down");
  expect(await next).toBe("next");
});
