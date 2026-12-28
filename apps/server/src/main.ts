import { serve } from "@hono/node-server";
import {
  cachedCheck,
  describeError,
  loadSealer,
  ollamaHeaders,
  pingDatabase,
  readinessCheckPeriodMs,
  saveChannelStates,
} from "@request-agent/core";

import { createAgentClient } from "./agent/client.ts";
import { type ChannelHandler, createChannelHandler } from "./channel-handler.ts";
import { loadChannelPlans } from "./channel-plans.ts";
import { createChannelStates } from "./channel-states.ts";
import { runChannels } from "./channels.ts";
import { loadAgentEnv, loadEnv, settingsProblems } from "./config.ts";
import { startEmail } from "./email/start.ts";
import { leaveToTeam } from "./leave-to-team.ts";
import { createLogger } from "./logger.ts";
import { startModelWatch } from "./model-ends.ts";
import { createHealthApp, createReadiness, ollamaHasModel, openAIHasModel } from "./readiness.ts";
import { createShutdown } from "./shutdown.ts";
import { startSlack } from "./slack/start.ts";
import { startWidget } from "./widget/start.ts";

// The server of KIRA: it receives the messages of the channels, classifies them, has the agent
// handle them in its own process, checks the answers and sends them.

const problems = settingsProblems();
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
const env = loadEnv();
const agentEnv = loadAgentEnv();
const sealer = loadSealer();
const logger = createLogger("KIRA", env.LOG_LEVEL);
const agent = createAgentClient({ url: agentEnv.AGENT_URL, password: agentEnv.AGENT_PASSWORD });

// Longest wait for the work in progress when the server stops: an answer being written or sent ends
// in this time. Under the stop_grace_period of compose.production.yaml, after which Docker cuts it.
const shutdownTimeoutMs = 25_000;
const shutdown = createShutdown({
  timeoutMs: shutdownTimeoutMs,
  onError: (error) => {
    logger.error("A part of the server could not stop well", { error: describeError(error) });
  },
});

// One database pool and one classifier for every channel, created only when a channel needs them.
let channelHandler: ChannelHandler | undefined;
const handler = () => {
  channelHandler ??= createChannelHandler(agent, {
    onDatabaseError: (error) => {
      logger.error("Database connection lost", { error: describeError(error) });
    },
    onLimitCut: (run) => {
      // Expected for a message that makes the agent loop. Frequent cuts mean the limits do not fit
      // the machine that runs the model, or the context window the prompts of the agent: docs/agent.md
      // tells how to measure them again.
      logger.warn("The agent was stopped by a limit before it ended its answer", {
        messageId: run.messageId,
        limit: run.cutBy,
        modelCalls: run.modelCalls.length,
      });
    },
    onSessionNotEnded: (messageId, error) => {
      logger.warn("The agent could not end the session of a handled message", {
        messageId,
        error: describeError(error),
      });
    },
    onComparisonFailed: (messageId, error) => {
      logger.warn("A new request could not be fully compared with the others", {
        messageId,
        error: describeError(error),
      });
    },
  });
  return channelHandler;
};
shutdown.onStop(() => {
  channelHandler?.stop();
  return Promise.resolve();
});

// Each check runs at most once per period, however often /ready is asked.
const readiness = createReadiness({
  database: cachedCheck(() => pingDatabase(handler().db), readinessCheckPeriodMs),
  model: cachedCheck(() => {
    const { provider, baseUrl, model, apiKey } = env.chatModel;
    return provider === "openai"
      ? openAIHasModel({ baseUrl, model, apiKey })
      : ollamaHasModel({ baseUrl, model, headers: ollamaHeaders(apiKey) });
  }, readinessCheckPeriodMs),
  agent: cachedCheck(() => agent.ready(), readinessCheckPeriodMs),
});

const health = serve(
  { fetch: createHealthApp(readiness).fetch, hostname: env.SERVER_HOST, port: env.SERVER_PORT },
  () => {
    logger.info(`Health checks on ${env.SERVER_HOST}:${env.SERVER_PORT}: /health and /ready`);
  },
);
health.once("error", (error) => {
  logger.error("The health checks could not listen", { error: describeError(error) });
  process.exitCode = 1;
});

// The web interface tells the administrators when the service is about to stop a model.
void startModelWatch({ chatModel: env.chatModel, db: () => handler().db, logger });

const states = createChannelStates({
  save: (reports) => saveChannelStates(handler().db, reports),
  onError: (error) => {
    logger.error("The state of the channels could not be kept", { error: describeError(error) });
  },
});
let isStopping = false;

// Ends the work in progress, then the process. What was not started waits for the next start.
function stopServer(): void {
  if (isStopping) {
    return;
  }
  isStopping = true;
  states.stop();
  logger.info("Stopping: the work in progress ends, the rest waits for the next start");
  void shutdown.stop().then(async (isOver) => {
    if (!isOver) {
      logger.warn("Stopped before the end of the work in progress: the next start does it again");
      process.exit(1);
    }
    await channelHandler?.close();
    process.exit(0);
  });
}

// Channels connect in the background: /health and /ready answer even while they are starting.
void runChannels({
  load: () => loadChannelPlans(handler().db, sealer),
  starts: { SLACK: startSlack, EMAIL: startEmail, WIDGET: startWidget },
  context: { handler, logger, onStop: shutdown.onStop },
  leaveToTeam: (channel, before) =>
    leaveToTeam(() => handler().db, channel, {
      logger: {
        info: (message) => {
          logger.info(message);
        },
        error: (message, error) => {
          logger.error(message, { error: describeError(error) });
        },
      },
      isStopping: () => isStopping,
      before,
    }),
  states,
  setReadiness: (name, state) => {
    readiness.setChannel(name, state);
  },
  // compose.production.yaml starts it again. Started by hand, it has to be started again by hand.
  restart: stopServer,
  isStopping: () => isStopping,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, stopServer);
}
