import { describe, expect, it } from "vitest";

import agent from "./agent.ts";

describe("the agent", () => {
  it("has none of the tools of eve, and has eve delete each session when it ends", () => {
    expect(agent).toMatchObject({
      defaultTools: false,
      experimental: { workflow: { retention: 0 } },
    });
  });
});
