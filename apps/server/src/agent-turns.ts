// Runs the work of the agent for every channel together, at most one message of a known person and one
// of a stranger at a time. A model on this machine answers one call at a time: with more messages at
// once, each call would wait for all the others, and exceed the time limits, measured on one message.
// Known people still never wait for the messages of strangers. Once the server stops, a turn that comes
// is refused: its message waits for the next start.
export function createAgentTurns(stopping?: AbortSignal) {
  const last: Record<"known" | "stranger", Promise<unknown>> = {
    known: Promise.resolve(),
    stranger: Promise.resolve(),
  };
  return function inTurn<Result>(isKnown: boolean, work: () => Promise<Result>): Promise<Result> {
    const lane = isKnown ? "known" : "stranger";
    const result = last[lane].then(() => {
      stopping?.throwIfAborted();
      return work();
    });
    last[lane] = result.catch(() => {});
    return result;
  };
}
