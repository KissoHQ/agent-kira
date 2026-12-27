// What a channel gives back when the server stops: it takes nothing new, and resolves once the work
// already started is over.
export type Stop = () => Promise<void>;

export interface Shutdown {
  // Everything registered stops at the same time. What registers later, such as a channel that was
  // still connecting, stops at once.
  onStop: (stop: Stop) => void;
  // Tells whether all the work was over in time.
  stop: () => Promise<boolean>;
}

// Stops the server without cutting its work in the middle, such as an answer that is being sent. What
// was not started waits in the database, and the next start takes it up.
export function createShutdown(options: {
  timeoutMs: number;
  onError: (error: unknown) => void;
}): Shutdown {
  const stops: Stop[] = [];
  let isStopping = false;

  async function end(stop: Stop): Promise<void> {
    try {
      await stop();
    } catch (error) {
      options.onError(error);
    }
  }

  return {
    onStop: (stop) => {
      if (isStopping) {
        void end(stop);
      } else {
        stops.push(stop);
      }
    },
    stop: () => {
      isStopping = true;
      const tooLate = new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, options.timeoutMs).unref();
      });
      return Promise.race([Promise.all(stops.map(end)).then(() => true), tooLate]);
    },
  };
}
