// The logs of the server, one line per event on the standard output, which Docker collects. A
// line holds the time, the level, the message and, as JSON, the values that go with it. The errors go
// through describeError first, so the texts of the people stay out of the logs.

export const logLevels = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof logLevels)[number];

// Characters that move the cursor of a terminal or end a line: an email can bring some in, such as in
// the name of its file, and they would hide or forge what the reader of the logs sees.
// oxlint-disable-next-line no-control-regex
const controls = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;

export type LogData = Record<string, unknown>;

export interface Logger {
  debug: (message: string, data?: LogData) => void;
  info: (message: string, data?: LogData) => void;
  warn: (message: string, data?: LogData) => void;
  error: (message: string, data?: LogData) => void;
}

// Writes one line. Errors go to the standard error, the rest to the standard output.
export type LogWriter = (level: LogLevel, line: string) => void;

const writeToConsole: LogWriter = (level, line) => {
  if (level === "error") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
};

export function createLogger(
  name: string,
  minimum: LogLevel,
  write: LogWriter = writeToConsole,
): Logger {
  const lowest = logLevels.indexOf(minimum);
  const log = (level: LogLevel) => (message: string, data?: LogData) => {
    if (logLevels.indexOf(level) < lowest) {
      return;
    }
    const values = data === undefined ? "" : ` ${JSON.stringify(data)}`;
    write(
      level,
      `${new Date().toISOString()} ${level.toUpperCase()} (${name}): ${message}${values}`.replaceAll(
        controls,
        " ",
      ),
    );
  };
  return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") };
}
