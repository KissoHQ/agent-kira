import { EventEmitter } from "node:events";

import { WebClient } from "@slack/web-api";
import { describe, expect, it } from "vitest";

import { escapeForSlack, keepConnected, openSocket, slackHistory } from "./connect.ts";

describe("escapeForSlack", () => {
  it("keeps a text written by the model from notifying a channel or hiding a link", () => {
    expect(escapeForSlack("Prévenez <!channel> & lisez <https://evil.example|la doc>")).toBe(
      "Prévenez &lt;!channel&gt; &amp; lisez &lt;https://evil.example|la doc&gt;",
    );
  });
});

// A client of Slack whose attempts to connect fail or succeed as the test says.
function fakeSocket(outcomes: ("connects" | "is refused" | "closes at once")[]) {
  const emitter = new EventEmitter();
  let starts = 0;
  return {
    startsOf: () => starts,
    lose: () => emitter.emit("disconnected"),
    socket: {
      on: (event: string, listener: () => void) => emitter.on(event, listener),
      start: () => {
        const outcome = outcomes[starts];
        starts += 1;
        if (outcome === "connects") {
          emitter.emit("connected");
          return Promise.resolve();
        }
        emitter.emit("disconnected");
        // The client of Slack gives no reason in this case.
        const reason = outcome === "is refused" ? new Error("HTTP 503") : undefined;
        return Promise.reject(reason);
      },
      disconnect: () => {
        emitter.emit("disconnected");
        return Promise.resolve();
      },
    },
  };
}

// A Slack that gives these answers, one after the other.
function historyWith(answers: Record<string, unknown>[]) {
  const calls: string[] = [];
  const client = new WebClient("xoxb-test", {
    retryConfig: { retries: 0 },
    fetch: async (url, init) => {
      const request = new Request(url, init);
      calls.push(`${new URL(request.url).pathname}?${await request.text()}`);
      return Response.json(answers.shift() ?? { ok: true });
    },
  });
  return { history: slackHistory(client), calls };
}

describe("slackHistory", () => {
  it("reads a channel and a thread to their last page, from the time given", async () => {
    const { history, calls } = historyWith([
      { ok: true, messages: [{ ts: "2" }], response_metadata: { next_cursor: "next=" } },
      { ok: true, messages: [{ ts: "1" }], response_metadata: { next_cursor: "" } },
      { ok: true, messages: [{ ts: "3" }] },
    ]);
    const since = new Date("2026-12-20T10:00:00.250Z");

    expect(await history.messages("C1", since)).toEqual([{ ts: "2" }, { ts: "1" }]);
    expect(await history.replies("C1", "1793000000.000100", since)).toEqual([{ ts: "3" }]);

    expect(calls).toEqual([
      "/api/conversations.history?channel=C1&oldest=1797760800.250000&limit=200",
      "/api/conversations.history?channel=C1&oldest=1797760800.250000&limit=200&cursor=next%3D",
      "/api/conversations.replies?channel=C1&ts=1793000000.000100&oldest=1797760800.250000&limit=200",
    ]);
  });

  it("lists the channels, and tells when the app has no right to", async () => {
    const { history } = historyWith([
      {
        ok: true,
        channels: [
          { id: "C1", is_ext_shared: true },
          { id: "D1", is_im: true },
        ],
      },
      { ok: false, error: "missing_scope", needed: "channels:read" },
      { ok: false, error: "invalid_auth" },
    ]);

    expect(await history.channels()).toEqual([
      { id: "C1", isDirect: false, isShared: true },
      { id: "D1", isDirect: true, isShared: false },
    ]);
    expect(await history.channels()).toBeUndefined();
    await expect(history.channels()).rejects.toThrow("invalid_auth");
  });
});

describe("openSocket", () => {
  it("tells that a connection is lost, and does not open it again by itself", () => {
    const socket = openSocket("xapp-test", {});
    const events: string[] = [];
    socket.on("disconnected", () => events.push("disconnected"));
    socket.on("reconnecting", () => events.push("reconnecting"));

    // What the client says when Slack closes the connection.
    socket.emit("close");

    expect(events).toEqual(["disconnected"]);
  });
});

describe("keepConnected", () => {
  it("opens a lost connection again, however many times Slack refuses it", async () => {
    const { socket, lose, startsOf } = fakeSocket([
      "connects",
      "is refused",
      "closes at once",
      "connects",
    ]);
    const states: boolean[] = [];
    const failures: unknown[] = [];
    const events = {
      onConnection: (isConnected: boolean) => states.push(isConnected),
      onFailure: (error: unknown) => failures.push(error),
    };
    const connection = keepConnected(socket, events, [1]);

    await connection.start();
    lose();
    await expect.poll(startsOf).toBe(4);

    expect(states).toEqual([true, false, true]);
    expect(failures).toEqual([
      new Error("HTTP 503"),
      new Error("Slack closed the connection before it was ready"),
    ]);
  });

  it("does not open again a connection that the server closed", async () => {
    const { socket, startsOf } = fakeSocket(["connects", "connects"]);
    const events = { onConnection: () => {}, onFailure: () => {} };
    const connection = keepConnected(socket, events, [1]);
    await connection.start();

    await connection.close();
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });

    expect(startsOf()).toBe(1);
  });
});
