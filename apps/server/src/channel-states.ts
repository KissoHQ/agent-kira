import { type ChannelProblem, type ChannelReport, channelStatePeriodMs } from "@request-agent/core";

type Channel = ChannelReport["channel"];
type Report = ChannelReport & { since: Date };

// A service such as Slack closes its connections now and then, and they open again at once: only one
// that stays lost for this long is a problem for the team.
const defaultLostAfterMs = 90_000;

export interface ChannelStatesOptions {
  save: (reports: Report[]) => Promise<void>;
  onError: (error: unknown) => void;
  lostAfterMs?: number;
  periodMs?: number;
  now?: () => Date;
}

export interface ChannelStates {
  // What the server is about to do with the channel, before it connects.
  begin: (channel: Channel, plan: Pick<ChannelReport, "state" | "source" | "settingsAt">) => void;
  label: (channel: Channel, label: string) => void;
  connection: (channel: Channel, isConnected: boolean) => void;
  problem: (channel: Channel, problem: ChannelProblem) => void;
  stop: () => void;
}

// Follows the state of each channel, and writes it in the database for the web interface, which runs in
// another process: at each change, and again and again, so a server that stopped is noticed.
export function createChannelStates(options: ChannelStatesOptions): ChannelStates {
  const now = options.now ?? (() => new Date());
  const reports = new Map<Channel, Report>();
  const losses = new Map<Channel, NodeJS.Timeout>();
  let saving = Promise.resolve();

  function save(): void {
    if (reports.size > 0) {
      saving = saving.then(() => options.save([...reports.values()])).catch(options.onError);
    }
  }
  const beating = setInterval(save, options.periodMs ?? channelStatePeriodMs);
  beating.unref();

  function change(channel: Channel, given: Partial<ChannelReport>): void {
    const report = reports.get(channel);
    if (report === undefined) {
      return;
    }
    const next = { ...report, ...given };
    if (next.state !== report.state || next.problem !== report.problem) {
      reports.set(channel, { ...next, since: now() });
      save();
    } else if (next.label !== report.label) {
      reports.set(channel, next);
      save();
    }
  }

  function endLoss(channel: Channel): void {
    clearTimeout(losses.get(channel));
    losses.delete(channel);
  }

  // Told once it lasts, unless a person must act: a refused key stays refused.
  function lose(channel: Channel): void {
    if (losses.has(channel) || reports.get(channel)?.state === "PROBLEM") {
      return;
    }
    const timer = setTimeout(() => {
      losses.delete(channel);
      change(channel, { state: "PROBLEM", problem: "UNREACHABLE" });
    }, options.lostAfterMs ?? defaultLostAfterMs);
    timer.unref();
    losses.set(channel, timer);
  }

  return {
    begin: (channel, plan) => {
      reports.set(channel, { channel, label: null, problem: null, ...plan, since: now() });
      save();
    },
    label: (channel, label) => {
      change(channel, { label });
    },
    connection: (channel, isConnected) => {
      if (isConnected) {
        endLoss(channel);
        change(channel, { state: "ON", problem: null });
      } else {
        lose(channel);
      }
    },
    problem: (channel, problem) => {
      if (problem === "UNREACHABLE") {
        lose(channel);
      } else {
        endLoss(channel);
        change(channel, { state: "PROBLEM", problem });
      }
    },
    stop: () => {
      clearInterval(beating);
      for (const timer of losses.values()) {
        clearTimeout(timer);
      }
    },
  };
}
