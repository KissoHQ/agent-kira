import { once } from "node:events";
import { Agent, createServer, get, type ServerResponse } from "node:http";

import { describe, expect, it } from "vitest";

import { closeServer, keepAliveBehindProxyMs } from "./http-server.ts";

describe("closeServer", () => {
  it("answers the request in progress, then does not wait for the connection a proxy keeps", async () => {
    const started = Promise.withResolvers<ServerResponse>();
    const server = createServer(
      { keepAliveTimeout: keepAliveBehindProxyMs },
      (_request, response) => {
        started.resolve(response);
      },
    );
    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    const port = typeof address === "object" ? address?.port : undefined;
    const proxy = new Agent({ keepAlive: true });
    const answered = once(get({ port, host: "127.0.0.1", agent: proxy }), "response");
    const response = await started.promise;

    const closed = closeServer(server);
    response.end("done");

    const [answer] = await answered;
    expect(answer).toMatchObject({ statusCode: 200 });
    Reflect.get(Object(answer), "resume")?.call(answer);
    await closed;
    proxy.destroy();
  });
});
