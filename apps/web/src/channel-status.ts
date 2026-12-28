import type { ChannelProblem, ToldState } from "@request-agent/core";

// What the pages tell about a channel, from what the server last wrote and what was saved since.
export type ChannelStatus = { source: ToldState["source"]; label: string | null } & (
  | { kind: "OFF" | "CONNECTING" | "ON" }
  // Saved, and not yet taken up by the server, which looks every few seconds.
  | { kind: "CHANGING" }
  | { kind: "PROBLEM"; problem: ChannelProblem; since: Date }
  // The server is stopped, or never started since these pages exist.
  | { kind: "SILENT"; since: Date | undefined }
);

export function channelStatus(
  state: ToldState | undefined,
  // Whether the server still has to take up what was saved.
  isWaiting: (state: ToldState) => boolean,
): ChannelStatus {
  if (state === undefined) {
    return { kind: "SILENT", since: undefined, source: null, label: null };
  }
  const { source, label } = state;
  if (state.isSilent) {
    return { kind: "SILENT", since: state.seenAt, source, label };
  }
  if (isWaiting(state)) {
    return { kind: "CHANGING", source, label };
  }
  return state.state === "PROBLEM"
    ? {
        kind: "PROBLEM",
        problem: state.problem ?? "UNREACHABLE",
        since: state.since,
        source,
        label,
      }
    : { kind: state.state, source, label };
}

// Over by itself in a moment: the page looks again.
export const isPassing = ({ kind }: ChannelStatus) => kind === "CHANGING" || kind === "CONNECTING";
