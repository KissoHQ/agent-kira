import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

// The server in a process of its own, with these settings only.
async function start(env: Record<string, string>) {
  const server = spawn(process.execPath, [fileURLToPath(new URL("main.ts", import.meta.url))], {
    env,
  });
  const exit = once(server, "exit");
  const [out, errors] = await Promise.all([text(server.stdout), text(server.stderr)]);
  const [code] = await exit;
  return { code: Number(code), out, errors };
}

it("does not start with a channel set in part, and names every setting to correct", async () => {
  const { code, out, errors } = await start({
    MODEL_PROVIDER: "openai",
    OPENAI_MODEL: "test-model",
    AGENT_PASSWORD: "p".repeat(32),
    SERVER_DATABASE_URL: "postgresql://request_agent_server:secret@127.0.0.1:1/none",
    SLACK_BOT_TOKEN: "xoxb-test",
    EMAIL_USER: "agent",
  });

  expect(code).toBe(1);
  expect(out).toBe("");
  expect(errors).toContain("SLACK_APP_TOKEN");
  expect(errors).toContain("EMAIL_IMAP_HOST");
}, 20_000);
