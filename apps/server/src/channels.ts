import { describeError } from "@request-agent/core";

import type { ChannelContext, StartChannel } from "./channel.ts";
import { type ChannelPlan, type ChannelPlans, needsRestart } from "./channel-plans.ts";
import type { ChannelStates } from "./channel-states.ts";
import type { EmailEnv, SlackTokens, WidgetEnv } from "./config.ts";
import type { ChannelState } from "./readiness.ts";
import { retryUntilDone } from "./retry.ts";
import type { WidgetAccess } from "./widget/start.ts";

export const channelNames = { SLACK: "Slack", EMAIL: "Email", WIDGET: "Widget" } as const;
type Channel = keyof typeof channelNames;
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

  async function start<Settings>(
    channel: Channel,
    { settings, source, settingsAt, failure }: ChannelPlan<Settings>,
    connect: (channelContext: ChannelContext, given: Settings) => Promise<void>,
  ): Promise<void> {
    const name = channelNames[channel];
    states.begin(channel, {
      state: settings === undefined ? "OFF" : "CONNECTING",
      source,
      settingsAt,
    });
    if (failure !== undefined) {
      logger.error(`${name} has settings that cannot be used`, { error: describeError(failure) });
    }
    if (settings === undefined) {
      if (failure === undefined) {
        logger.info(`${name} is off: it is set in the web interface, or by the installation`);
        setReadiness(name, "off");
      } else {
        states.problem(channel, "UNREADABLE");
        setReadiness(name, "error");
      }
      return;
    }
    let hasStarted = false;
    let isConnected = true;
    const show = () => {
      if (hasStarted) {
        setReadiness(name, isConnected ? "on" : "error");
        states.connection(channel, isConnected);
      }
    };
    try {
      await connect(
        {
          ...context,
          onConnection: (state) => {
            isConnected = state;
            show();
          },
          onProblem: (problem) => {
            states.problem(channel, problem);
          },
          onLabel: (label) => {
            states.label(channel, label);
          },
        },
        settings,
      );
      hasStarted = true;
      show();
      if (failure !== undefined) {
        states.problem(channel, "UNREADABLE");
      }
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
      widget = next.WIDGET.settings;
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
