import { describe, expect, it } from "vitest";

import { streamedRequest, streamOf } from "../../test/streamed-request.ts";
import { announcedSize, receiveBody } from "./body.ts";

const chunk = (size: number) => new Uint8Array(size).fill(97);

describe("announcedSize", () => {
  it("reads the size, unless the request is sent without telling it", () => {
    expect(announcedSize(new Headers({ "content-length": "12" }))).toBe(12);
    expect(announcedSize(new Headers())).toBeUndefined();
    expect(
      announcedSize(new Headers({ "content-length": "12", "transfer-encoding": "chunked" })),
    ).toBeUndefined();
  });
});

describe("receiveBody", () => {
  it("gives a body up to the limit, and nothing for a request without one", async () => {
    const empty = new Request("http://127.0.0.1/", { method: "POST" });

    expect(await receiveBody(streamedRequest(streamOf([chunk(3), chunk(2)])), 5)).toEqual(chunk(5));
    expect(await receiveBody(empty, 5)).toEqual(new Uint8Array());
  });

  it("stops at the limit, without reading the rest", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk(10));
      },
    });

    expect(await receiveBody(streamedRequest(endless), 25)).toBe("TOO_LARGE");
    expect(sent).toBeLessThan(10);
  });

  it("gives up a client that sends nothing more, and one that leaves", async () => {
    const silent = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(chunk(1));
      },
    });
    const broken = new ReadableStream<Uint8Array>({
      pull: () => Promise.reject(new Error("The connection is closed")),
    });

    expect(await receiveBody(streamedRequest(silent), 5, 20)).toBe("TOO_SLOW");
    expect(await receiveBody(streamedRequest(broken), 5)).toBe("CUT");
  });
});
