import { describe, expect, it, vi } from "vitest";

import type { ChannelContext } from "./channel.ts";
import type { ChannelPlans } from "./channel-plans.ts";
import { type ChannelsOptions, runChannels } from "./channels.ts";
import type { WidgetEnv } from "./config.ts";
import type { WidgetAccess } from "./widget/start.ts";

const off = { settings: undefined, source: null, settingsAt: null };
const tokens = { botToken: "xoxb-1", appToken: "xapp-1" };
const widgetEnv = (origins: string[]): WidgetEnv => ({
  WIDGET_ALLOWED_ORIGINS: origins,
  WIDGET_IDENTITY_SECRETS: new Map(),
  ATTACHMENTS_DIR: "/data",
  WIDGET_HOST: "127.0.0.1",
  WIDGET_PORT: 4113,
  WIDGET_TRUST_PROXY: false,
  WIDGET_ATTACHMENTS_QUOTA_MB: 1,
});
const plansWith = (plans: Partial<ChannelPlans>): ChannelPlans => ({
  SLACK: off,
  EMAIL: off,
  WIDGET: off,
  ...plans,
});

const site = (origins: string[]) => plansWith({ WIDGET: { ...off, settings: widgetEnv(origins) } });

// The channels with these plans, the last one again and again.
function run(answers: (ChannelPlans | Error)[], given: Partial<ChannelsOptions["starts"]> = {}) {
  const readiness = new Map<string, string>();
  const told: string[] = [];
  const restart = vi.fn<() => void>(() => {
    isStopping = true;
  });
  let isStopping = false;
  let loads = 0;
  const starts = {
    SLACK: vi.fn<ChannelsOptions["starts"]["SLACK"]>(),
    EMAIL: vi.fn<ChannelsOptions["starts"]["EMAIL"]>(),
    WIDGET: vi.fn<ChannelsOptions["starts"]["WIDGET"]>(),
    ...given,
  };
  const running = runChannels({
    load: () => {
      const answer = answers[Math.min(loads, answers.length - 1)];
      loads += 1;
      return answer instanceof Error || answer === undefined
        ? Promise.reject(answer ?? new Error("Nothing to load"))
        : Promise.resolve(answer);
    },
    starts,
    context: {
      handler: () => {
        throw new Error("Not used");
      },
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      onStop: () => {},
    },
    states: {
      begin: (channel, { state }) => told.push(`${channel} ${state}`),
      label: () => {},
      connection: (channel, isConnected) => told.push(`${channel} ${isConnected}`),
      problem: (channel, problem) => told.push(`${channel} ${problem}`),
      stop: () => {},
    },
    setReadiness: (name, state) => readiness.set(name, state),
    restart,
    isStopping: () => isStopping,
    watchPeriodMs: 1,
    loadRetryDelaysMs: [1],
  });
  return { running, readiness, told, restart, starts, loadsOf: () => loads };
}

describe("runChannels", () => {
  it("starts the channels that are set, and tells the state of each one", async () => {
    const { running, readiness, told, starts } = run([
      plansWith({ SLACK: { settings: tokens, source: "SITE", settingsAt: new Date() } }),
    ]);
    await running;

    await expect.poll(() => readiness.get("Slack")).toBe("on");
    expect(starts.SLACK).toHaveBeenCalledWith(expect.anything(), tokens);
    expect(starts.EMAIL).not.toHaveBeenCalled();
    expect(readiness.get("Email")).toBe("off");
    expect(told).toEqual(["SLACK CONNECTING", "EMAIL OFF", "WIDGET OFF", "SLACK true"]);
  });

  it("waits for the database, and keeps the others when a channel cannot be used", async () => {
    const { running, readiness, told, starts } = run([
      new Error("The database is down"),
      plansWith({
        SLACK: { ...off, source: "SITE", failure: new Error("The keys cannot be read") },
        EMAIL: { ...off },
        WIDGET: { ...off, settings: widgetEnv(["https://un.exemple.fr"]) },
      }),
    ]);
    await running;

    await expect.poll(() => readiness.get("Widget")).toBe("on");
    expect(starts.SLACK).not.toHaveBeenCalled();
    expect(readiness.get("Slack")).toBe("error");
    expect(told).toContain("SLACK UNREADABLE");
  });

  it("tells a channel that fails to start, or that loses its connection", async () => {
    let context: ChannelContext | undefined;
    const { running, readiness, told } = run(
      [
        plansWith({
          SLACK: { ...off, settings: tokens },
          WIDGET: { ...off, settings: widgetEnv(["https://un.exemple.fr"]) },
        }),
      ],
      {
        SLACK: (given) => {
          context = given;
          return Promise.resolve();
        },
        WIDGET: () => Promise.reject(new Error("The port is busy")),
      },
    );
    await running;
    await expect.poll(() => readiness.get("Widget")).toBe("error");

    context?.onConnection(false);
    expect(readiness.get("Slack")).toBe("error");
    context?.onProblem("KEY_REFUSED");
    expect(told.slice(-2)).toEqual(["SLACK false", "SLACK KEY_REFUSED"]);
  });

  it("starts the server again once for new accounts, and not when nothing changed", async () => {
    const saved = { settings: tokens, source: "SITE", settingsAt: new Date(1) } as const;
    const same = run([plansWith({ SLACK: saved })]);
    await same.running;
    await expect.poll(same.loadsOf).toBeGreaterThan(5);
    expect(same.restart).not.toHaveBeenCalled();

    const changed = run([
      plansWith({ SLACK: saved }),
      new Error("The database is down"),
      plansWith({ SLACK: { ...saved, settingsAt: new Date(2) } }),
    ]);
    await changed.running;
    await expect.poll(() => changed.restart.mock.calls.length).toBe(1);
    expect(changed.loadsOf()).toBe(3);
  });

  it("gives the widget its new sites while it runs", async () => {
    let access: (() => WidgetAccess) | undefined;
    const { running, restart } = run(
      [site(["https://un.exemple.fr"]), site(["https://un.exemple.fr", "https://deux.exemple.fr"])],
      {
        WIDGET: (_context, settings) => {
          access = settings.access;
          return Promise.resolve();
        },
      },
    );
    await running;

    await expect.poll(() => access?.().WIDGET_ALLOWED_ORIGINS).toHaveLength(2);
    expect(restart).not.toHaveBeenCalled();
  });
});
