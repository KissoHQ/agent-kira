import { describe, expect, it } from "vitest";

import { createLogger, type LogLevel } from "./logger.ts";

function capture(minimum: LogLevel) {
  const lines: { level: LogLevel; line: string }[] = [];
  const logger = createLogger("KIRA", minimum, (level, line) => lines.push({ level, line }));
  return { logger, lines };
}

describe("createLogger", () => {
  it("writes the level, the name, the message and its values as JSON", () => {
    const { logger, lines } = capture("debug");

    logger.warn("The agent was stopped by a limit", { limit: "step-limit" });

    expect(lines).toEqual([
      {
        level: "warn",
        line: expect.stringMatching(
          /^\d{4}-\d\d-\d\dT[\d:.]+Z WARN \(KIRA\): The agent was stopped by a limit \{"limit":"step-limit"\}$/,
        ),
      },
    ]);
  });

  it("leaves out the levels below the one asked for", () => {
    const { logger, lines } = capture("warn");

    logger.debug("debug");
    logger.info("info");
    logger.warn("warn");
    logger.error("error");

    expect(lines.map(({ level }) => level)).toEqual(["warn", "error"]);
  });

  it("keeps on one line, without commands for the terminal, a text that an email brought", () => {
    const { logger, lines } = capture("info");

    logger.error("Email \u001B[2Jreceived\r\n2026-01-01 INFO forged", { file: "a\u009Bb\u2028c" });

    expect(lines[0]?.line).toMatch(
      /ERROR \(KIRA\): Email  \[2Jreceived 2026-01-01 INFO forged \{"file":"a b c"\}$/,
    );
  });
});
