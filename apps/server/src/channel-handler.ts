import {
  connectDatabase,
  createClassifier,
  createDuplicateJudge,
  createEmbedder,
  type Database,
  loadClassifierEnv,
  loadEmbeddingModel,
  loadServerDatabaseEnv,
  type TurnInput,
} from "@request-agent/core";

import type { AgentClient } from "./agent/client.ts";
import { type AgentRun, type HandledMessage, handleMessage } from "./agent/handle-message.ts";
import { createAgentTurns } from "./agent-turns.ts";
import { loadHandlingLimits } from "./config.ts";
import type { Identity } from "./inbox.ts";

export interface ChannelHandler {
  db: Database;
  // Starts no other work of the agent: what waits for its turn is refused.
  stop: () => void;
  // Closes the connections to the database.
  close: () => Promise<void>;
  handle: (input: TurnInput, identity: Identity) => Promise<HandledMessage>;
}

export interface ChannelHandlerEvents {
  onDatabaseError: (error: Error) => void;
  // A run of the agent that a limit cut is reported, so the team sees whether the limits fit the
  // machine that runs Ollama.
  onLimitCut: (run: AgentRun) => void;
  onSessionNotEnded: (messageId: string, error: unknown) => void;
  onComparisonFailed: (messageId: string, error: unknown) => void;
}

// What every channel adapter needs: the database, with the restricted role of the server, and the
// agent, reached through its client, after the classifier.
export function createChannelHandler(
  agent: AgentClient,
  events: ChannelHandlerEvents,
): ChannelHandler {
  // The limits first: a wrong one is named, even when the settings of the model are missing too.
  const limits = loadHandlingLimits();
  const classifierEnv = loadClassifierEnv();
  const { db, close } = connectDatabase(loadServerDatabaseEnv().SERVER_DATABASE_URL, {
    onError: events.onDatabaseError,
  });
  const model = { ...classifierEnv.chatModel, timeoutMs: limits.classificationTimeoutMs };
  const classify = createClassifier(model);
  const judgeDuplicate = createDuplicateJudge(model);
  const embedder = createEmbedder(loadEmbeddingModel(), { timeoutMs: limits.embeddingTimeoutMs });
  const stopping = new AbortController();
  const inTurn = createAgentTurns(stopping.signal);
  const isLocal = classifierEnv.chatModel.provider === "ollama";
  const runAgent = (input: TurnInput) =>
    handleMessage(agent, db, input, {
      classify,
      judgeDuplicate,
      embedder,
      reviewThreshold: classifierEnv.CLASSIFICATION_REVIEW_THRESHOLD,
      agentTimeoutMs: limits.agentTimeoutMs,
      timeZone: limits.timeZone,
      onAgentRun: (run) => {
        if (run.cutBy !== undefined) {
          events.onLimitCut(run);
        }
      },
      onSessionNotEnded: events.onSessionNotEnded,
      onComparisonFailed: events.onComparisonFailed,
    });
  return {
    db,
    stop: () => {
      stopping.abort(new Error("The server stops"));
    },
    close,
    handle: (input, { isKnown }) =>
      isLocal ? inTurn(isKnown, () => runAgent(input)) : runAgent(input),
  };
}
