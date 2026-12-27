import type { ServerType } from "@hono/node-server";
import { keepAliveBehindProxyMs } from "@request-agent/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { listenForWidget } from "./start.ts";

const host = "127.0.0.1";
const servers: ServerType[] = [];

async function start(port: number): Promise<ServerType> {
  const server = await listenForWidget(() => new Response("ok"), host, port);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

describe("listenForWidget", () => {
  it("keeps a connection open for longer than the reverse proxy does", async () => {
    expect(await start(0)).toHaveProperty("keepAliveTimeout", keepAliveBehindProxyMs);
  });

  it("says in plain words that the port is busy and how to choose another one", async () => {
    const { port } = z.object({ port: z.number() }).parse((await start(0)).address());

    await expect(start(port)).rejects.toThrow(
      `Port ${port} of ${host} is already in use, often by another agent server still running. Stop it, or choose another port with WIDGET_PORT in .env.`,
    );
  });
});
