import { EventEmitter } from "node:events";

import { WebClient } from "@slack/web-api";
import { describe, expect, it } from "vitest";

import { escapeForSlack, keepConnected, openSocket, slackHistory, slackWebApi } from "./connect.ts";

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
function slackThatAnswers(answers: Record<string, unknown>[]) {
  const calls: string[] = [];
  const client = new WebClient("xoxb-test", {
    retryConfig: { retries: 0 },
    fetch: async (url, init) => {
      const request = new Request(url, init);
      calls.push(`${new URL(request.url).pathname}?${await request.text()}`);
      return Response.json(answers.shift() ?? { ok: true });
    },
  });
  return {
    client,
    history: slackHistory(client),
    web: slackWebApi({ client, finder: client }, "UBOT"),
    calls,
  };
}

const mark = (messageId: string) => ({
  event_type: "kira_answer",
  event_payload: { message_id: messageId },
});

const reply = (user: string, ts: string, messageId?: string) => ({
  user,
  ts,
  text: "Bien reçu",
  ...(messageId !== undefined && { metadata: mark(messageId) }),
});

async function allOf(pages: AsyncIterable<unknown[]>): Promise<unknown[]> {
  const all: unknown[] = [];
  for await (const page of pages) {
    all.push(...page);
  }
  return all;
}

describe("slackWebApi", () => {
  const answer = { channel: "C1", threadTs: "1793000000.000100", messageId: "m1" };
  it("marks an answer with the message it answers", async () => {
    const { web, calls } = slackThatAnswers([{ ok: true, ts: "1793000090.000100" }]);

    expect(await web.postInThread({ ...answer, text: "Bien reçu" })).toEqual({
      ts: "1793000090.000100",
    });

    const [path, body] = calls[0]?.split("?") ?? [];
    expect(path).toBe("/api/chat.postMessage");
    expect(JSON.parse(new URLSearchParams(body).get("metadata") ?? "")).toEqual(mark("m1"));
  });

  it("finds its own answer to that message, and not the mark of someone else", async () => {
    const { web, calls } = slackThatAnswers([
      { ok: true, messages: [reply("UALICE", "1"), reply("UBOT", "2"), reply("UBOT", "3", "m0")] },
      { ok: true, messages: [reply("UOTHER", "4", "m1"), reply("UBOT", "5", "m1")] },
      { ok: false, error: "thread_not_found" },
      { ok: false, error: "internal_error" },
    ]);
    const find = () => web.findInThread({ ...answer, since: "1793000050.000100" });

    expect(await find()).toBeUndefined();
    expect(await find()).toEqual({ ts: "5" });
    expect(await find()).toBeUndefined();
    await expect(find()).rejects.toThrow("internal_error");

    expect(calls[0]).toBe(
      "/api/conversations.replies?channel=C1&ts=1793000000.000100&oldest=1793000050.000100&include_all_metadata=true&limit=200",
    );
  });
});

describe("slackHistory", () => {
  it("reads a channel and a thread to their last page, from the time given", async () => {
    const { history, calls } = slackThatAnswers([
      { ok: true, messages: [{ ts: "2" }], response_metadata: { next_cursor: "next=" } },
      { ok: true, messages: [{ ts: "1" }], response_metadata: { next_cursor: "" } },
      { ok: true, messages: [{ ts: "3" }] },
    ]);
    const since = new Date("2026-12-20T10:00:00.250Z");

    expect(await allOf(history.messages("C1", since))).toEqual([{ ts: "2" }, { ts: "1" }]);
    expect(await allOf(history.replies("C1", "1793000000.000100", since))).toEqual([{ ts: "3" }]);

    // With an end, so Slack gives the newest first.
    const latest = new URLSearchParams(calls[0]?.split("?")[1]).get("latest");
    expect(Number(latest) * 1000).toBeGreaterThan(Date.now());
    expect(calls).toEqual([
      `/api/conversations.history?channel=C1&oldest=1797760800.250000&latest=${latest}&limit=200`,
      `/api/conversations.history?channel=C1&oldest=1797760800.250000&latest=${latest}&limit=200&cursor=next%3D`,
      "/api/conversations.replies?channel=C1&ts=1793000000.000100&oldest=1797760800.250000&limit=200",
    ]);
  });

  it("stops at the page where its caller has enough", async () => {
    const { history, calls } = slackThatAnswers([
      { ok: true, messages: [{ ts: "2" }], response_metadata: { next_cursor: "next=" } },
    ]);

    for await (const page of history.messages("C1", new Date())) {
      expect(page).toEqual([{ ts: "2" }]);
      break;
    }

    expect(calls).toHaveLength(1);
  });

  it("lists the channels, and tells when the app has no right to", async () => {
    const { history, calls } = slackThatAnswers([
      {
        ok: true,
        channels: [
          { id: "C1", is_shared: false, is_ext_shared: false, unlinked: 0 },
          // Shared with another organization until then.
          { id: "C4", is_shared: false, is_ext_shared: false, unlinked: 1_790_000_000 },
          { id: "C2", is_shared: true, is_ext_shared: true },
          // Slack does not say that it is internal.
          { id: "C3" },
          { id: "D1", is_im: true },
        ],
      },
      { ok: false, error: "missing_scope", needed: "channels:read" },
      { ok: false, error: "invalid_auth" },
    ]);

    expect(await history.channels()).toEqual([
      { id: "C1", isDirect: false, isInternal: true },
      { id: "C4", isDirect: false, isInternal: false },
      { id: "C2", isDirect: false, isInternal: false },
      { id: "C3", isDirect: false, isInternal: false },
      { id: "D1", isDirect: true, isInternal: false },
    ]);
    expect(calls).toEqual([
      "/api/users.conversations?types=public_channel%2Cprivate_channel%2Cmpim%2Cim&exclude_archived=true&limit=200",
    ]);
    expect(await history.channels()).toBeUndefined();
    await expect(history.channels()).rejects.toThrow("invalid_auth");
  });

  it("tells the workspace of a person, unless Slack does not know or tell it", async () => {
    const { history, calls } = slackThatAnswers([
      { ok: true, user: { id: "UANNA", team_id: "T1" } },
      { ok: false, error: "user_not_found" },
      { ok: false, error: "missing_scope", needed: "users:read" },
      { ok: false, error: "internal_error" },
    ]);

    expect(await history.teamOf("UANNA")).toBe("T1");
    expect(calls).toEqual(["/api/users.info?user=UANNA"]);
    expect(await history.teamOf("UBOB")).toBeUndefined();
    expect(await history.teamOf("UBOB")).toBeUndefined();
    await expect(history.teamOf("UBOB")).rejects.toThrow("internal_error");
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
