// Time to receive any body, whatever its size.
const baseTimeMs = 10_000;
// The slowest upload waited for, about 500 kbit/s: a phone on a poor network sends faster. Without a
// speed, a few clients that send one byte at a time would keep every place to themselves.
const slowestBytesPerMs = 64;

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
  allowedMs = baseTimeMs + (announcedSize(request.headers) ?? maxBytes) / slowestBytesPerMs,
): Promise<ReceivedBody> {
  const reader = request.body?.getReader();
  if (reader === undefined) {
    return new Uint8Array();
  }
  let isLate = false;
  const timer = setTimeout(() => {
    isLate = true;
    // Ends the read below, which waits for bytes that do not come.
    reader.cancel().catch(() => {});
  }, allowedMs);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      // The next bytes only come after these ones.
      // oxlint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        return isLate ? "TOO_SLOW" : new Uint8Array(Buffer.concat(chunks));
      }
      size += value.length;
      if (size > maxBytes) {
        reader.cancel().catch(() => {});
        return "TOO_LARGE";
      }
      chunks.push(value);
    }
  } catch {
    return isLate ? "TOO_SLOW" : "CUT";
  } finally {
    clearTimeout(timer);
  }
}
