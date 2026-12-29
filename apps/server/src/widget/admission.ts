import { createRateLimiter, type RateLimit } from "@request-agent/core";

// The widget is public: these limits keep one client from using the slow model, the memory or
// the disk of the server for everyone else.

// A person writes a few messages, each one handled in minutes by the model.
export const messageRate: RateLimit = {
  max: 10,
  windowMs: 10 * 60 * 1000,
  maxKeys: 10_000,
  forgetsOldest: true,
};
// An open conversation asks for its answer every 5 seconds, and a whole company can share one
// address: this leaves room for 25 of them at once. An answered one is read once a minute.
export const readRate: RateLimit = {
  max: 1500,
  windowMs: 5 * 60 * 1000,
  maxKeys: 10_000,
  forgetsOldest: true,
};

// Messages waiting for the agent beyond which the widget asks people to come back later: the
// model takes minutes for each one on a CPU. Counted apart for the people the applications know and
// for strangers.
export const maxWaitingMessages = 100;
// So that one sender cannot fill the whole queue.
export const maxWaitingPerSender = 3;

export type WaitingRefusal = "QUEUE_FULL" | "TOO_MANY_FOR_SENDER";

// Counts the messages waiting for the agent, in total and for each sender. Taking a place and
// checking the limit happen together, without waiting in between, so requests that arrive at the
// same time cannot all pass a limit that only one of them should.
export function createWaitingCounter() {
  let total = 0;
  const bySender = new Map<string, number>();

  return {
    // Counts messages that already wait, such as those left by the last run of the server.
    add(count: number): void {
      total += count;
    },
    take(sender: string): WaitingRefusal | undefined {
      if (total >= maxWaitingMessages) {
        return "QUEUE_FULL";
      }
      const mine = bySender.get(sender) ?? 0;
      if (mine >= maxWaitingPerSender) {
        return "TOO_MANY_FOR_SENDER";
      }
      total += 1;
      bySender.set(sender, mine + 1);
      return undefined;
    },
    // Called once the message is handled or given up, or when it was not stored after all.
    release(sender: string | null): void {
      total = Math.max(total - 1, 0);
      if (sender === null) {
        return;
      }
      const mine = (bySender.get(sender) ?? 1) - 1;
      if (mine <= 0) {
        bySender.delete(sender);
      } else {
        bySender.set(sender, mine);
      }
    },
  };
}

// A message without files is small: it does not wait for the ones that carry some.
export const maxSmallBytes = 64 * 1024;
// Requests that carry files are read whole into memory: only a few at a time, the next ones wait
// their turn, and beyond a bounded number of waiting ones they are refused.
export const maxConcurrentUploads = 4;
export const maxWaitingUploads = 50;

// Runs tasks a few at a time, in their order of arrival. Undefined when too many already wait.
export function createSlots(maxRunning: number, maxWaiting: number) {
  let running = 0;
  const waiting: (() => void)[] = [];

  return {
    async run<T>(task: () => Promise<T>): Promise<{ value: T } | undefined> {
      if (running >= maxRunning) {
        if (waiting.length >= maxWaiting) {
          return undefined;
        }
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
        });
      } else {
        running += 1;
      }
      try {
        return { value: await task() };
      } finally {
        const next = waiting.shift();
        if (next === undefined) {
          running -= 1;
        } else {
          // The slot passes to the next task without being freed in between.
          next();
        }
      }
    },
  };
}

// The places of one group of people. The people an application vouches for have their own, so
// strangers, however many they are, never take them.
export function createPlaces() {
  return {
    rate: createRateLimiter(messageRate),
    waiting: createWaitingCounter(),
    uploads: createSlots(maxConcurrentUploads, maxWaitingUploads),
  };
}

export type Places = ReturnType<typeof createPlaces>;
