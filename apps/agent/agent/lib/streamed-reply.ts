import { type AgentTurnReply, describeError } from "@request-agent/core";

// fetch of Node.js gives up on an answer whose headers, or next bytes, take more than 300 s, and
// a turn takes longer on a CPU. The answer sends its headers at once, then a space at this interval
// while the turn runs, then the result: JSON allows spaces before a value.
const defaultHeartbeatMs = 15_000;

// The answer to a turn, sent as the turn runs: its headers at once, spaces while it runs, then
// its result, or why it failed.
export function streamedReply(
  reply: Promise<AgentTurnReply>,
  heartbeatMs = defaultHeartbeatMs,
): Response {
  const encoder = new TextEncoder();
  let heartbeat: NodeJS.Timeout | undefined;
  let isGone = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const beat = () => {
        controller.enqueue(encoder.encode(" "));
      };
      // The headers leave with the first piece of the body.
      beat();
      heartbeat = setInterval(beat, heartbeatMs);
      const answer = await reply.catch((error: unknown) => ({ error: describeError(error) }));
      clearInterval(heartbeat);
      if (!isGone) {
        controller.enqueue(encoder.encode(JSON.stringify(answer)));
        controller.close();
      }
    },
    // The server left, such as when it stopped: writing to it again would fail, outside of any request.
    cancel() {
      isGone = true;
      clearInterval(heartbeat);
    },
  });
  return new Response(stream, { headers: { "content-type": "application/json" } });
}
