import { describe, expect, it } from "vitest";

import { useAppTestDatabase, useTestDatabase } from "../test/database.ts";
import { organizations } from "./db/schema.ts";
import { describeError, describeFailure } from "./describe-error.ts";
import { storeInboundMessage } from "./messages/inbox.ts";

useTestDatabase();
const getAppDatabase = useAppTestDatabase();

const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("It was expected to fail");
    },
    (error: unknown) => error,
  );

describe("describeError", () => {
  it("tells why a query failed, without the message it was storing", async () => {
    const failure = await failureOf(
      storeInboundMessage(getAppDatabase(), {
        channel: "EMAIL",
        conversationExternalId: "thread",
        externalId: "refused\u0000",
        sender: "paul@acme.example",
        bodyText: "Mon mot de passe est secret-123.",
        raw: { source: "a".repeat(1_000_000) },
        sentAt: new Date(),
      }),
    );

    const description = describeError(failure);

    expect(description).toBe("The database query failed: a value was refused (22021)");
  });

  it("names the rule that refused the data, without the data", async () => {
    const values = { name: "Acme", emailDomain: "acme.example" };
    await getAppDatabase().insert(organizations).values(values);

    const failure = await failureOf(getAppDatabase().insert(organizations).values(values));

    expect(describeError(failure)).toMatch(
      /^The database query failed: duplicate key value violates unique constraint "(\w+)" \(23505, table organizations, constraint \1\)$/,
    );
  });

  it("does not quote a value that PostgreSQL could not read", async () => {
    const failure = await failureOf(
      getAppDatabase().execute("select 'Bonjour, ici Paul'::integer"),
    );

    expect(describeError(failure)).toBe("The database query failed: a value was refused (22P02)");
  });

  it("does not quote the answer of a model that is not in the expected format", () => {
    expect(
      describeError(new SyntaxError(`Unexpected token 'P', "Paul a un"... is not valid`)),
    ).toBe("A text is not in the expected format");
    expect(
      describeError(
        new Error("JSON parsing failed: Text: Paul a un souci.\nError message: Unexpected token"),
      ),
    ).toBe("JSON parsing failed: Text: not shown.\nError message: Unexpected token");
  });

  it("hides the email addresses, such as in the refusal of a mail server", () => {
    expect(describeError(new Error("550 5.1.1 <paul.martin@acme.example>: user unknown"))).toBe(
      "550 5.1.1 <<address>>: user unknown",
    );
  });

  it("gives the code of a failure that has no message, and any value thrown", () => {
    const refused = Object.assign(new AggregateError([]), { code: "ECONNREFUSED" });

    expect(describeError(refused)).toBe("ECONNREFUSED");
    expect(describeError("refused")).toBe("refused");
    expect(describeError(undefined)).toBe("undefined");
  });

  it("bounds the length of what it says", () => {
    expect(describeError(new Error("a".repeat(33_000_000))).length).toBeLessThanOrEqual(500);
  });
});

describe("describeFailure", () => {
  it("adds where the code failed, and leaves out the texts of the error", async () => {
    const failure = await failureOf(
      getAppDatabase().execute("select 'Bonjour, ici Paul'::integer"),
    );

    const [description, ...frames] = describeFailure(failure).split("\n");

    expect(description).toBe("The database query failed: a value was refused (22P02)");
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => /^\s+at /.test(frame))).toBe(true);
  });

  it("leaves out the lines of a text that look like the ones of a stack", () => {
    const failure = new Error("Refused: Bonjour\n    at Paul's desk, code 1234\n    at 10:00");

    const [, ...frames] = describeFailure(failure).split("\n    at ").slice(2);

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.join(" ")).not.toContain("1234");
  });
});
