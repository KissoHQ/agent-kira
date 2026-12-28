import { type ServerType, serve } from "@hono/node-server";

import { closeServer, describeError, keepAliveBehindProxyMs } from "@request-agent/core";

import type { ChannelContext } from "../channel.ts";
import type { WidgetEnv } from "../config.ts";
import { createWidgetApp } from "./adapter.ts";

type Fetch = Parameters<typeof serve>[0]["fetch"];

// Listens for the widget, and resolves once it listens. A busy port is told in plain words.
export function listenForWidget(fetch: Fetch, hostname: string, port: number): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const serverOptions = { keepAliveTimeout: keepAliveBehindProxyMs };
    const server = serve({ fetch, hostname, port, serverOptions }, () => {
      server.off("error", onError);
      resolve(server);
    });
    function onError(error: NodeJS.ErrnoException) {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(
              `Port ${port} of ${hostname} is already in use, often by another agent server still running. Stop it, or choose another port with WIDGET_PORT in .env.`,
              { cause: error },
            )
          : error,
      );
    }
    server.once("error", onError);
  });
}

// The sites and the keys in use, which change while the widget runs.
export type WidgetAccess = Pick<WidgetEnv, "WIDGET_ALLOWED_ORIGINS" | "WIDGET_IDENTITY_SECRETS">;

// Starts the widget for the applications that embed it.
//
// The widget listens on its own port, apart from /health and /ready: it sees the address of each
// person and reads no request body before its own limits.
export async function startWidget(
  { handler, logger, onStop }: Pick<ChannelContext, "handler" | "logger" | "onStop">,
  { env, access }: { env: WidgetEnv; access: () => WidgetAccess },
): Promise<void> {
  if (env.WIDGET_IDENTITY_SECRETS.size === 0) {
    logger.warn(
      "The widget has no key of an application: every person of the widget is unverified",
    );
  }
  const { db, handle } = handler();
  const { app } = await createWidgetApp({
    db,
    handle,
    get allowedOrigins() {
      return access().WIDGET_ALLOWED_ORIGINS;
    },
    get identitySecrets() {
      return access().WIDGET_IDENTITY_SECRETS;
    },
    attachmentsDir: env.ATTACHMENTS_DIR,
    attachmentsQuotaBytes: env.WIDGET_ATTACHMENTS_QUOTA_MB * 1024 * 1024,
    trustProxy: env.WIDGET_TRUST_PROXY,
    logger: {
      info: (message) => {
        logger.info(message);
      },
      error: (message, error) => {
        logger.error(message, { error: describeError(error) });
      },
    },
    onStop,
  });
  const server = await listenForWidget(app.fetch, env.WIDGET_HOST, env.WIDGET_PORT);
  onStop(() => closeServer(server));
  logger.info(`Widget listening on ${env.WIDGET_HOST}:${env.WIDGET_PORT}`);
}
