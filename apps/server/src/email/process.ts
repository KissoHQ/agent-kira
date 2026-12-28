import { fork } from "node:child_process";
import { once } from "node:events";
import { type Readable, pipeline } from "node:stream";

export interface ReaderListener<Step> {
  // What the program sends, in its order.
  onStep: (step: Step) => void;
  // The program is gone. Everything it sent was given to onStep before. It was killed when it did not
  // stop by itself, nor at the request of the server.
  onStopped: (error: Error, wasKilled?: boolean) => void;
  // The program could not start: the cause is this server, and not what there is to read.
  onNotStarted: (error: Error) => void;
}

// The beginning of what a program writes when it stops is enough to know why.
const maxErrorLength = 4096;

// Why the program stopped, without the message of its own errors, which could quote the email.
export function causeIn(written: string): string {
  const cause = /^(?:FATAL ERROR: .*|\w*Error(?: \[\w+\])?(?=:|$))/m.exec(written)?.[0];
  return cause === undefined ? "" : `, ${cause}`;
}

// Starts a program that reads what strangers wrote, in a process of its own: a text made to be slow
// or to fill the memory keeps or stops this process, never the server. A thread is not enough: Node.js
// does not always stop only the thread that exceeds its memory. The process gets the data to read
// and none of the settings of the server, which hold its secrets. Gives the function that stops it,
// which waits until it is gone, so its memory is free before the next one starts. What is too large to
// be sent at once comes as an input, which the process reads on its standard input.
export function startReader<Step>(
  program: URL,
  data: object,
  memoryMb: number,
  { onStep, onStopped, onNotStarted }: ReaderListener<Step>,
  input?: Readable,
): () => Promise<void> {
  const reader = fork(program, {
    env: {},
    execArgv: [`--max-old-space-size=${memoryMb}`],
    // Keeps the bytes of the email and the dates as they are.
    serialization: "advanced",
    stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe", "ipc"],
  });
  let written = "";
  reader.stderr?.setEncoding("utf8").on("data", (text: string) => {
    written = (written + text).slice(0, maxErrorLength);
  });
  reader.on("message", onStep);
  reader.on("error", onNotStarted);
  // Comes after "exit", once everything the process sent and wrote was read.
  reader.on("close", (code, signal) => {
    onStopped(
      new Error(`The process stopped (${signal ?? code}${causeIn(written)})`),
      signal === "SIGKILL",
    );
  });
  // Not connected when the process could not start, such as when the server has too many files open:
  // the "error" event says so.
  if (reader.connected) {
    // A process that stopped before it got the data says so with its "close" event.
    reader.send(data, () => {});
  }
  if (input !== undefined && reader.stdin !== null) {
    pipeline(input, reader.stdin, (error) => {
      // The end of an input that failed looks like the end of the data: the process must not answer.
      if (error) {
        onStopped(error);
      }
    });
  }
  return async () => {
    const isRunning =
      reader.pid !== undefined && reader.exitCode === null && reader.signalCode === null;
    if (isRunning) {
      const gone = once(reader, "exit");
      reader.kill("SIGKILL");
      await gone;
    }
  };
}

// The end of the last reading, so emails are read one at a time: a large one made to be slow takes
// half of the memory of the server.
let lastReading: Promise<unknown> = Promise.resolve();

// Runs a reading when the ones before it are over, whether they succeeded or not.
export function readInTurn<Result>(read: () => Promise<Result>): Promise<Result> {
  const reading = lastReading.then(read, read);
  lastReading = reading.catch(() => {});
  return reading;
}
