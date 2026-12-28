import { describe, expect, it, vi } from "vitest";

import type { ChannelContext } from "./channel.ts";
import type { ChannelPlans } from "./channel-plans.ts";
import { type ChannelsOptions, runChannels } from "./channels.ts";
import type { WidgetEnv } from "./config.ts";
import type { WidgetAccess } from "./widget/start.ts";

const off = { settings: undefined, source: null, settingsAt: null, answersSince: null };
const unreadable = { problem: "UNREADABLE", error: new Error("The keys cannot be read") } as const;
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
  const left: string[] = [];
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
      label: (channel, label) => told.push(`${channel} is ${label}`),
      connection: (channel, isConnected) => told.push(`${channel} ${isConnected}`),
      problem: (channel, problem) => told.push(`${channel} ${problem}`),
      stop: () => {},
    },
    leaveToTeam: (channel, before) => {
      left.push(before === undefined ? channel : `${channel} before ${before.getTime()}`);
      return Promise.resolve(true);
    },
    setReadiness: (name, state) => readiness.set(name, state),
    restart,
    isStopping: () => isStopping,
    watchPeriodMs: 1,
    loadRetryDelaysMs: [1],
  });
  return { running, readiness, told, left, restart, starts, loadsOf: () => loads };
}

describe("runChannels", () => {
  it("starts the channels that are set, and tells the state of each one", async () => {
    const { running, readiness, told, left, starts } = run([
      plansWith({ SLACK: { ...off, settings: tokens, source: "SITE", settingsAt: new Date() } }),
    ]);
    await running;

    await expect.poll(() => readiness.get("Slack")).toBe("on");
    expect(starts.SLACK).toHaveBeenCalledWith(expect.anything(), tokens);
    expect(starts.EMAIL).not.toHaveBeenCalled();
    expect(readiness.get("Email")).toBe("off");
    expect(told).toEqual(["SLACK CONNECTING", "EMAIL OFF", "WIDGET OFF", "SLACK true"]);
    // What the channels that are off had received goes to the team.
    expect(left).toEqual(["EMAIL", "WIDGET"]);
  });

  it("leaves to the team what a channel plugged in again had received before", async () => {
    const plan = { ...off, settings: tokens, answersSince: new Date(5) };
    let context: ChannelContext | undefined;
    const { running, readiness, left } = run([plansWith({ SLACK: plan })], {
      SLACK: (given) => {
        context = given;
        return Promise.resolve();
      },
    });
    await running;

    await expect.poll(() => readiness.get("Slack")).toBe("on");
    expect(left).toContain("SLACK before 5");
    await context?.leaveToTeam();
    expect(left.at(-1)).toBe("SLACK");
  });

  it("waits for the database, and keeps the others when a channel cannot be used", async () => {
    const { running, readiness, told, left, starts } = run([
      new Error("The database is down"),
      plansWith({
        SLACK: { ...off, source: "SITE", failure: unreadable },
        EMAIL: { ...off },
        WIDGET: { ...off, settings: widgetEnv(["https://un.exemple.fr"]) },
      }),
    ]);
    await running;

    await expect.poll(() => readiness.get("Widget")).toBe("on");
    expect(starts.SLACK).not.toHaveBeenCalled();
    expect(readiness.get("Slack")).toBe("error");
    expect(told).toContain("SLACK UNREADABLE");
    // Its messages wait for the right secret.
    expect(left).toEqual(["EMAIL"]);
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

  it("tells a key refused when answering until an answer goes out", async () => {
    let context: ChannelContext | undefined;
    const { running, told } = run([plansWith({ SLACK: { ...off, settings: tokens } })], {
      SLACK: (given) => {
        context = given;
        return Promise.resolve();
      },
    });
    await running;
    context?.onConnection(true);
    told.length = 0;

    context?.onAnswer("KEY_REFUSED");
    context?.onAnswer("KEY_REFUSED");
    expect(told).toEqual(["SLACK KEY_REFUSED"]);
    // The connection comes back: the key is still refused.
    context?.onConnection(true);
    expect(told.at(-1)).toBe("SLACK KEY_REFUSED");
    context?.onAnswer(undefined);
    expect(told.at(-1)).toBe("SLACK true");
  });

  it("tells what becomes wrong in the widget while it runs, and that it is repaired", async () => {
    const good = site(["https://un.exemple.fr"]);
    const plans = [good, plansWith({ WIDGET: { ...good.WIDGET, failure: unreadable } }), good];
    const { running, told, restart } = run(plans);
    await running;

    await expect
      .poll(() => told.filter((line) => line.startsWith("WIDGET")))
      .toEqual(["WIDGET CONNECTING", "WIDGET true", "WIDGET UNREADABLE", "WIDGET true"]);
    expect(restart).not.toHaveBeenCalled();
  });

  it("starts the server again once for new accounts, and not when nothing changed", async () => {
    const saved = { ...off, settings: tokens, source: "SITE", settingsAt: new Date(1) } as const;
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
