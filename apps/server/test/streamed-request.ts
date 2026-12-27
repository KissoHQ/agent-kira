// A request whose body comes piece by piece, without telling its size, as from a socket.
export function streamedRequest(
  body: ReadableStream<Uint8Array>,
  contentType = "application/octet-stream",
): Request {
  // Node.js asks for `duplex`, which the types of the browsers do not have.
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    body,
    headers: { "content-type": contentType },
    duplex: "half",
  };
  return new Request("http://127.0.0.1/widget/messages", init);
}

export function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}
