import { closeServer, connectDatabase, describeError, describeFailure } from "@request-agent/core";

import { createWebApp } from "./app.ts";
import { loadWebEnv } from "./config.ts";
import { listen } from "./listen.ts";
import { createMailer, longestSendMs } from "./mailer.ts";

const env = loadWebEnv();
const { db, close } = connectDatabase(env.APP_DATABASE_URL, {
  onError: (error) => {
    console.error("Database connection lost:", describeError(error));
  },
});
// The emails still leaving, which a stop waits for.
const background = new Set<Promise<void>>();
const app = createWebApp({
  db,
  timeZone: env.WEB_TIME_ZONE,
  trustProxy: env.WEB_TRUST_PROXY,
  attachmentsDir: env.ATTACHMENTS_DIR,
  attachmentRetentionDays: env.ATTACHMENT_RETENTION_DAYS,
  publicOrigin: env.WEB_PUBLIC_ORIGIN,
  adminEmail: env.WEB_ADMIN_EMAIL,
  accountMail:
    env.accountMail === undefined
      ? undefined
      : {
          ...createMailer(env.accountMail),
          origin: env.accountMail.origin,
          address: env.accountMail.from,
        },
  linkOrigin: env.linkOrigin,
  sealer: env.sealer,
  widgetOrigin: env.WIDGET_PUBLIC_ORIGIN,
  onBackground: (work) => {
    background.add(work);
    void work.finally(() => background.delete(work));
  },
  onError: (error) => {
    console.error("Request failed:", describeFailure(error));
  },
  onAudit: (event) => {
    console.info(`${new Date().toISOString()} ${event}`);
  },
});

const server = await listen(app.fetch, env.WEB_HOST, env.WEB_PORT).catch(async (error: Error) => {
  console.error(error.message);
  await close();
  process.exit(1);
});
console.info(`Web interface listening on http://${env.WEB_HOST}:${env.WEB_PORT}`);

// Waits this long for the requests in progress and the emails leaving when stopping, then stops anyway,
// so a slow client cannot keep the process alive until an orchestrator kills it. Within the
// stop_grace_period of compose.production.yaml.
const shutdownTimeoutMs = longestSendMs + 5_000;

// Stops accepting requests, then closes the database pool.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    setTimeout(() => {
      if (background.size > 0) {
        console.error(`Stopped with ${background.size} emails that may not have left`);
      }
      process.exit(1);
    }, shutdownTimeoutMs).unref();
    void closeServer(server)
      .then(() => Promise.all(background))
      .then(close)
      .then(() => process.exit(0));
  });
}
