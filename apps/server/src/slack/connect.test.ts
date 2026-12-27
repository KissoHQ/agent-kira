import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { escapeForSlack, keepConnected, openSocket } from "./connect.ts";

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
