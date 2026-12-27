import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { Readable } from "node:stream";

// Delay of the probes that keep a silent connection open on the network, as fetch sends them.
const keepAliveMs = 60_000;

// Responses that never have a body, which Response refuses to be given.
const bodylessStatuses = new Set([204, 205, 304]);

// fetch for Ollama, which waits as long as the signal of the call allows. The fetch of Node.js gives up
// when an answer has not started after 300 s, a limit only another dependency can change, and Ollama
// starts its answer once it has read the whole prompt, after the calls that wait before it.
export const patientFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = Buffer.from(await request.arrayBuffer());
  const send = new URL(request.url).protocol === "https:" ? requestHttps : requestHttp;
  return new Promise((resolve, reject) => {
    const outgoing = send(
      request.url,
      {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        signal: request.signal,
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        const headers = Object.entries(incoming.headersDistinct).flatMap(([name, values = []]) =>
          values.map((value): [string, string] => [name, value]),
        );
        if (bodylessStatuses.has(status)) {
          incoming.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        // The same stream for Node.js, which the types of the browser do not know.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const answer = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(answer, { status, headers }));
      },
    );
    outgoing.setSocketKeepAlive(true, keepAliveMs);
    // The reason of the signal tells a time limit from a cancelled call, as with fetch.
    outgoing.on("error", (error) => {
      reject(request.signal.aborted ? request.signal.reason : error);
    });
    outgoing.end(body);
  });
};
