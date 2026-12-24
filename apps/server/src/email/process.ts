import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";

// Starts a program that reads what strangers wrote, in a process of its own: a text made to be slow
// or to fill the memory keeps or stops this process, never the server. A thread is not enough: Node.js
// does not always stop only the thread that exceeds its memory. The process gets the data to read
// and none of the settings of the server, which hold its secrets. It is stopped with
// stopReader once it answered, or after a time limit.
export function startReader(program: URL, data: object, memoryMb: number): ChildProcess {
  const reader = fork(program, {
    env: {},
    execArgv: [`--max-old-space-size=${memoryMb}`],
    // Keeps the bytes of the email and the dates as they are.
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  // A process that stopped before it got the data says so with its "exit" event.
  reader.send(data, () => {});
  return reader;
}

// Waits until the process is gone, so its memory is free before the next one starts.
export async function stopReader(reader: ChildProcess): Promise<void> {
  const isRunning =
    reader.pid !== undefined && reader.exitCode === null && reader.signalCode === null;
  if (isRunning) {
    const gone = once(reader, "exit");
    reader.kill("SIGKILL");
    await gone;
  }
}
