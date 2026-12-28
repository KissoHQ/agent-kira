import { beforeEach, describe, expect, it } from "vitest";

import { type MailWatch, watchMail } from "./mail-watch.ts";

const start = Date.parse("2026-12-28T10:00:00Z");
const minute = 60_000;
const email = { to: "dana@team.example", subject: "Lien", text: "Bonjour" };

// The failures of nodemailer.
const unreachable = Object.assign(new Error("connect ECONNREFUSED"), { syscall: "connect" });
const refusalOf = (response: string) =>
  Object.assign(new Error("Refused"), {
    command: "RCPT TO",
    responseCode: Number(response.slice(0, 3)),
    response,
  });

let now: number;
let checks: number;
let checkFailure: Error | undefined;
let sendFailure: Error | undefined;
let logged: unknown[];
let watch: MailWatch;

const fails = (failure: Error | undefined) =>
  failure === undefined ? Promise.resolve() : Promise.reject(failure);

beforeEach(() => {
  now = start;
  checks = 0;
  checkFailure = undefined;
  sendFailure = undefined;
  logged = [];
  watch = watchMail(
    {
      send: () => fails(sendFailure),
      check: () => {
        checks += 1;
        return fails(checkFailure);
      },
    },
    (error) => logged.push(error),
    () => now,
  );
});

describe("watchMail", () => {
  it("asks the mail server once a minute at most, whoever asks", async () => {
    await Promise.all([watch.answers(), watch.answers()]);
    now += minute - 1;
    await watch.answers();
    expect(checks).toBe(1);

    now += 1;
    checkFailure = unreachable;
    expect(await watch.answers()).toBe(false);
    expect(logged).toEqual([unreachable]);
  });

  it("forgets a failure of a few seconds by itself", async () => {
    checkFailure = unreachable;
    await watch.answers();
    checkFailure = undefined;
    now += minute;

    // Shown once more, while the mail server is asked again.
    expect(watch.failingSince()).toBe("2026-12-28T10:00:00.000Z");
    await watch.answers();
    expect(watch.failingSince()).toBeUndefined();
  });

  it.each([
    ["for good", "553 5.7.1 sender not allowed"],
    ["for now", "452 4.5.3 too many emails"],
  ])("keeps showing emails refused %s until one leaves, even if signed in", async (_, answer) => {
    sendFailure = refusalOf(answer);
    await expect(watch.send(email)).rejects.toBe(sendFailure);

    expect(await watch.answers()).toBe(true);
    expect(watch.failingSince()).toBe("2026-12-28T10:00:00.000Z");
    sendFailure = undefined;
    await watch.send(email);
    expect(watch.failingSince()).toBeUndefined();
  });

  it("does not take one refused person for a failure of the mailbox", async () => {
    sendFailure = refusalOf("550 5.1.1 no such user");
    await expect(watch.send(email)).rejects.toBe(sendFailure);

    expect(watch.failingSince()).toBeUndefined();
  });

  it("does not tell everybody that one email failed: it would reveal who has an account", async () => {
    sendFailure = unreachable;
    await expect(watch.send(email)).rejects.toBe(sendFailure);

    expect(watch.failingSince()).toBeDefined();
    expect(await watch.answers()).toBe(true);
  });
});
