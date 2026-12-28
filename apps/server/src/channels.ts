import { type ChannelProblem, describeError } from "@request-agent/core";

import type { ChannelContext, StartChannel } from "./channel.ts";
import { type ChannelPlan, type ChannelPlans, needsRestart } from "./channel-plans.ts";
import type { ChannelStates } from "./channel-states.ts";
import type { EmailEnv, SlackTokens, WidgetEnv } from "./config.ts";
import type { ChannelState } from "./readiness.ts";
import { retryUntilDone } from "./retry.ts";
import type { WidgetAccess } from "./widget/start.ts";

export const channelNames = { SLACK: "Slack", EMAIL: "Email", WIDGET: "Widget" } as const;
type Channel = keyof typeof channelNames;
type PlanFailure = NonNullable<ChannelPlan<unknown>["failure"]>;
const channels = ["SLACK", "EMAIL", "WIDGET"] as const;

// An administrator waits in front of the page: the new settings are looked for this often.
const defaultWatchPeriodMs = 5_000;
// The database may start after the server.
const defaultLoadRetryDelaysMs = [5_000];

export interface ChannelsOptions {
  load: () => Promise<ChannelPlans>;
  starts: {
    SLACK: StartChannel<SlackTokens>;
    EMAIL: StartChannel<EmailEnv>;
    WIDGET: StartChannel<{ env: WidgetEnv; access: () => WidgetAccess }>;
  };
  context: Pick<ChannelContext, "handler" | "logger" | "onStop">;
  states: ChannelStates;
  // Files for the team the messages that a channel left without an answer. With a date, only those it
  // received before. False when the server stopped first.
  leaveToTeam: (channel: Channel, before?: Date) => Promise<boolean>;
  // The state of each channel for /ready.
  setReadiness: (name: string, state: ChannelState) => void;
  // Stops the server once its work in progress is over, so it starts again with the new settings. The
  // same way as an update, which loses no message and answers none twice.
  restart: () => void;
  isStopping: () => boolean;
  watchPeriodMs?: number;
  loadRetryDelaysMs?: number[];
}

// Starts each channel with its settings, then follows the changes an administrator makes in the web
// interface.
export async function runChannels(options: ChannelsOptions): Promise<void> {
  const { context, states, setReadiness, isStopping } = options;
  const { logger } = context;
  for (const channel of channels) {
    setReadiness(channelNames[channel], "starting");
  }
  const loaded = await retryUntilDone(options.load, {
    delaysMs: options.loadRetryDelaysMs ?? defaultLoadRetryDelaysMs,
    stopped: isStopping,
    onFailure: (error) => {
      logger.error("The settings of the channels could not be read, tried again later", {
        error: describeError(error),
      });
    },
  });
  if (loaded === undefined) {
    return;
  }
  let plans = loaded;
  let widget = plans.WIDGET.settings;
  // The channels that started, with what is wrong in each one while its connection is open.
  const running = new Map<
    Channel,
    { isConnected: boolean; problem?: ChannelProblem | undefined }
  >();

  function show(channel: Channel): void {
    const state = running.get(channel);
    if (state === undefined) {
      return;
    }
    const { isConnected, problem } = state;
    setReadiness(channelNames[channel], isConnected ? "on" : "error");
    if (isConnected && problem !== undefined) {
      states.problem(channel, problem);
    } else {
      states.connection(channel, isConnected);
    }
  }
  const change = (
    channel: Channel,
    given: { isConnected?: boolean; problem?: ChannelProblem | undefined },
  ) => {
    running.set(channel, { isConnected: false, ...running.get(channel), ...given });
    show(channel);
  };

  function tellFailure(channel: Channel, failure: PlanFailure): void {
    logger.error(`${channelNames[channel]} has settings that cannot be used`, {
      error: describeError(failure.error),
    });
  }
  // The state of a channel that does not run with these settings.
  function rest(channel: Channel, { source, settingsAt, failure }: ChannelPlan<unknown>): void {
    states.begin(channel, { state: "OFF", source, settingsAt });
    if (failure !== undefined) {
      tellFailure(channel, failure);
      states.problem(channel, failure.problem);
    }
    setReadiness(channelNames[channel], failure === undefined ? "off" : "error");
  }

  async function start<Settings>(
    channel: Channel,
    plan: ChannelPlan<Settings>,
    connect: (channelContext: ChannelContext, given: Settings) => Promise<void>,
  ): Promise<void> {
    const name = channelNames[channel];
    const { settings, source, settingsAt, answersSince, failure } = plan;
    if (settings === undefined) {
      rest(channel, plan);
      if (failure === undefined) {
        logger.info(`${name} is off: it is set in the web interface, or by the installation`);
        await options.leaveToTeam(channel);
      }
      return;
    }
    states.begin(channel, { state: "CONNECTING", source, settingsAt });
    if (failure !== undefined) {
      tellFailure(channel, failure);
    }
    try {
      // Unplugged then plugged in again before the server could see it, or given another mailbox.
      if (answersSince !== null && !(await options.leaveToTeam(channel, answersSince))) {
        return;
      }
      await connect(
        {
          ...context,
          answersSince,
          leaveToTeam: () => options.leaveToTeam(channel),
          onConnection: (isConnected) => {
            change(channel, { isConnected });
          },
          onProblem: (problem) => {
            states.problem(channel, problem);
          },
          onAnswer: (problem) => {
            if (running.get(channel)?.problem !== problem) {
              change(channel, { problem });
            }
          },
          onLabel: (label) => {
            states.label(channel, label);
          },
        },
        settings,
      );
      // A channel without a connection of its own is on once it started.
      change(channel, {
        isConnected: true,
        ...running.get(channel),
        ...(failure && { problem: failure.problem }),
      });
    } catch (error) {
      setReadiness(name, "error");
      states.problem(channel, "UNREACHABLE");
      logger.error(`${name} could not be started`, { error: describeError(error) });
    }
  }

  // Each one connects in the background: one that cannot does not hold the others.
  void start("SLACK", plans.SLACK, options.starts.SLACK);
  void start("EMAIL", plans.EMAIL, options.starts.EMAIL);
  void start("WIDGET", plans.WIDGET, (channelContext, env) =>
    options.starts.WIDGET(channelContext, { env, access: () => widget ?? env }),
  );
  if (plans.EMAIL.settings !== undefined) {
    states.label("EMAIL", plans.EMAIL.settings.EMAIL_ADDRESS);
  }

  // The widget takes its new settings while it runs: what is wrong in them comes and goes with them.
  function followWidget(next: ChannelPlan<WidgetEnv>): void {
    const { failure } = plans.WIDGET;
    widget = next.settings;
    if (next.failure?.problem === failure?.problem) {
      return;
    }
    if (next.settings === undefined) {
      rest("WIDGET", next);
      return;
    }
    if (next.failure !== undefined) {
      tellFailure("WIDGET", next.failure);
    }
    if (running.has("WIDGET")) {
      change("WIDGET", { problem: next.failure?.problem });
    }
  }

  async function follow(): Promise<void> {
    if (isStopping()) {
      return;
    }
    try {
      const next = await options.load();
      if (needsRestart(plans, next)) {
        logger.info("New settings of the channels: the server stops, then starts again with them");
        options.restart();
        return;
      }
      followWidget(next.WIDGET);
      plans = next;
    } catch (error) {
      logger.error("The settings of the channels could not be read", {
        error: describeError(error),
      });
    }
    watch();
  }
  function watch(): void {
    setTimeout(() => void follow(), options.watchPeriodMs ?? defaultWatchPeriodMs).unref();
  }
  watch();
}
