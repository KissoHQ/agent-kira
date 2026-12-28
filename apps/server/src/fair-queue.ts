// A task gives the time to wait before it runs again, in milliseconds, or undefined once it is done.
export type Task = () => Promise<number | undefined>;

export interface Place {
  // Lanes move at the same time: what waits in one never slows the others.
  lane: string;
  // Inside a lane, one task runs at a time unless told otherwise, and each sender has their turn: someone who sends fifty
  // messages does not make the others wait for all of them.
  sender: string;
}

interface Lane {
  // The senders with a task ready to run, in the order of their turns.
  turns: string[];
  // The tasks of each sender, in their order of arrival. The first one keeps its place while it
  // waits to run again, so the messages of a person are always handled in the order they wrote them.
  tasks: Map<string, Task[]>;
  // How many tasks run now, and at most. Those of one sender never run together.
  running: number;
  width: number;
}

// Runs the tasks of many senders. A task that fails is reported, then runs again after a delay: only
// a task that says it is done leaves the queue, so nothing is lost while the process lives.
export function createFairQueue(options: {
  onError: (error: unknown) => void;
  errorDelayMs: number;
  // How many tasks run together in a lane: one when it is not named here.
  widths?: Record<string, number>;
}) {
  const lanes = new Map<string, Lane>();
  let count = 0;
  const whenIdle: (() => void)[] = [];
  const running = new Set<Promise<void>>();
  let isStopped = false;

  async function attempt(task: Task): Promise<number | undefined> {
    try {
      return await task();
    } catch (error) {
      options.onError(error);
      return options.errorDelayMs;
    }
  }

  function finish(lane: Lane, sender: string, tasks: Task[]): void {
    tasks.shift();
    if (tasks.length === 0) {
      lane.tasks.delete(sender);
    } else {
      lane.turns.push(sender);
    }
    count -= 1;
    if (count === 0) {
      for (const listener of whenIdle.splice(0)) {
        listener();
      }
    }
  }

  function run(lane: Lane): void {
    if (lane.running >= lane.width || isStopped) {
      return;
    }
    const turns = takeTurns(lane).finally(() => running.delete(turns));
    running.add(turns);
  }

  const nextTurn = (lane: Lane) => (isStopped ? undefined : lane.turns.shift());

  async function takeTurns(lane: Lane): Promise<void> {
    lane.running += 1;
    for (let sender = nextTurn(lane); sender !== undefined; sender = nextTurn(lane)) {
      const tasks = lane.tasks.get(sender) ?? [];
      const [task] = tasks;
      if (task !== undefined) {
        // One after the other: this is what a lane is for.
        // oxlint-disable-next-line no-await-in-loop
        const delayMs = await attempt(task);
        if (delayMs === undefined) {
          finish(lane, sender, tasks);
        } else {
          const waiting = sender;
          setTimeout(() => {
            lane.turns.push(waiting);
            run(lane);
          }, delayMs);
        }
      }
    }
    lane.running -= 1;
  }

  return {
    push({ lane: name, sender }: Place, task: Task): void {
      const lane: Lane = lanes.get(name) ?? {
        turns: [],
        tasks: new Map(),
        running: 0,
        width: options.widths?.[name] ?? 1,
      };
      lanes.set(name, lane);
      count += 1;
      const tasks = lane.tasks.get(sender);
      if (tasks === undefined) {
        lane.tasks.set(sender, [task]);
        lane.turns.push(sender);
      } else {
        tasks.push(task);
      }
      run(lane);
    },
    // Starts no other task, and resolves once those that run are over.
    async stop(): Promise<void> {
      isStopped = true;
      await Promise.all(running);
    },
    // Resolves once no task is left, those that wait to run again included.
    async idle(): Promise<void> {
      if (count > 0) {
        await new Promise<void>((resolve) => {
          whenIdle.push(resolve);
        });
      }
    },
  };
}

export type FairQueue = ReturnType<typeof createFairQueue>;
