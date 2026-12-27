// How long a client may send nothing, or stay behind the slowest speed.
const maxDelayMs = 20_000;
// The slowest upload waited for, about 250 kbit/s: a phone on a poor network sends faster. The time
// follows what the client really sends, not the size it announces: a few clients that send nothing
// more would otherwise keep every place to themselves.
const slowestBytesPerMs = 32;
const firstBufferBytes = 64 * 1024;

// The size a request announces, or undefined when it does not say it before its end.
export function announcedSize(headers: Headers): number | undefined {
  const length = headers.get("content-length");
  return length === null || headers.has("transfer-encoding") ? undefined : Number(length);
}

export type ReceivedBody = Uint8Array<ArrayBuffer> | "TOO_LARGE" | "TOO_SLOW" | "CUT";

// The whole body of a request, up to `maxBytes`. "CUT" when the client left before its end.
export async function receiveBody(
  request: Request,
  maxBytes: number,
  delayMs = maxDelayMs,
): Promise<ReceivedBody> {
  const reader = request.body?.getReader();
  if (reader === undefined) {
    return new Uint8Array();
  }
  let isLate = false;
  let endsAt = performance.now() + delayMs;
  // One buffer, whatever the number of pieces: a client that sends one byte at a time takes no more
  // memory than another.
  let buffer = new Uint8Array(Math.min(firstBufferBytes, maxBytes));
  let size = 0;
  const waitForMore = () =>
    setTimeout(() => {
      isLate = true;
      // Ends the read below, which waits for bytes that do not come.
      reader.cancel().catch(() => {});
    }, endsAt - performance.now());
  let timer = waitForMore();
  try {
    for (;;) {
      // The next bytes only come after these ones.
      // oxlint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        return isLate ? "TOO_SLOW" : buffer.subarray(0, size);
      }
      const end = size + value.length;
      if (end > maxBytes) {
        reader.cancel().catch(() => {});
        return "TOO_LARGE";
      }
      if (end > buffer.length) {
        const larger = new Uint8Array(Math.min(maxBytes, Math.max(end, 2 * buffer.length)));
        larger.set(buffer.subarray(0, size));
        buffer = larger;
      }
      buffer.set(value, size);
      size = end;
      // Bytes sent fast at first give no time to stay silent later.
      endsAt = Math.min(endsAt + value.length / slowestBytesPerMs, performance.now() + delayMs);
      clearTimeout(timer);
      timer = waitForMore();
    }
  } catch {
    return isLate ? "TOO_SLOW" : "CUT";
  } finally {
    clearTimeout(timer);
  }
}
