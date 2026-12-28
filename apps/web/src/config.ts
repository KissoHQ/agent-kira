import { isAbsolute } from "node:path";

import {
  attachmentRetentionDays,
  loadAppDatabaseEnv,
  loadSealer,
  mailPorts,
  originOnly,
  parseEnv,
  type Sealer,
  timeZone,
} from "@request-agent/core";
import { z } from "zod";

import type { MailerSettings } from "./mailer.ts";

const port = z.coerce.number().int().min(1).max(65_535);

const webEnvSchema = z.object({
  // Only this machine by default: set 0.0.0.0 to open the interface to the network, behind HTTPS.
  WEB_HOST: z.string().min(1).default("127.0.0.1"),
  WEB_PORT: port.default(4112),
  // Folder where the widget writes the files people attach, the same as for the agent server.
  // Optional: without it, the files are listed but cannot be downloaded.
  ATTACHMENTS_DIR: z
    .string()
    .refine(isAbsolute, { message: "Must be an absolute path" })
    .optional(),
  // Days the daily purge keeps the attached files, as the page of the files tells the team.
  ATTACHMENT_RETENTION_DAYS: attachmentRetentionDays,
  // Set to true only behind a reverse proxy that adds the address of the person to X-Forwarded-For,
  // so the limit of sign-in attempts counts people and not the proxy.
  WEB_TRUST_PROXY: z.stringbool().default(false),
  // Origin of the interface as people reach it behind a reverse proxy, such as
  // https://kira.example.com: forms are only accepted from it.
  WEB_PUBLIC_ORIGIN: originOnly.optional(),
  // Origin of the widget as the browsers reach it, such as https://widget.example.com: written in the code
  // that a site copies.
  WIDGET_PUBLIC_ORIGIN: originOnly.optional(),
  // Time zone of the dates shown to the team, as an IANA name.
  WEB_TIME_ZONE: timeZone,
  // The only email that can create the first administrator, from the sign-in page. It receives a link,
  // so the settings below are needed too.
  WEB_ADMIN_EMAIL: z.email().max(254).toLowerCase().optional(),
});

const localHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// The links to the accounts are only sent with an address that nobody can listen to.
const isLinkOrigin = (origin: string) =>
  new URL(origin).protocol === "https:" || localHosts.has(new URL(origin).hostname);

// The mailbox that sends the links of the accounts: first administrator, invitations and forgotten
// passwords. Optional. Apart from the EMAIL_ settings, which make the agent read and answer a mailbox.
const mailerEnvSchema = z.object({
  WEB_SMTP_HOST: z.string().min(1),
  WEB_SMTP_PORT: port.default(mailPorts.smtp),
  WEB_SMTP_USER: z.string().min(1),
  WEB_SMTP_PASSWORD: z.string().min(1),
  // Address the emails come from: the login of the mailbox when it is an address.
  WEB_SMTP_FROM: z.email().optional(),
  // The links start with it, never with an address read from a request.
  WEB_PUBLIC_ORIGIN: originOnly.refine(isLinkOrigin, {
    message: "Must start with https://, since links to the accounts are sent with it",
  }),
});

export type AccountMailSettings = MailerSettings & { origin: string };

export type WebEnv = z.infer<typeof webEnvSchema> & {
  APP_DATABASE_URL: string;
  accountMail?: AccountMailSettings;
  // Start of the links of a mailbox given in the web interface.
  linkOrigin?: string;
  // Encrypts the keys that an administrator gives in the web interface.
  sealer?: Sealer;
};

function loadAccountMail(source: NodeJS.ProcessEnv): AccountMailSettings | undefined {
  const given = Object.keys(source).some((name) => name.startsWith("WEB_SMTP_") && source[name]);
  if (!given) {
    return undefined;
  }
  const env = parseEnv(mailerEnvSchema, source);
  const from = z.email().safeParse(env.WEB_SMTP_FROM ?? env.WEB_SMTP_USER);
  if (!from.success) {
    throw new Error(
      "Invalid environment configuration:\nWEB_SMTP_FROM is missing, while WEB_SMTP_USER is not an address",
    );
  }
  return {
    host: env.WEB_SMTP_HOST,
    port: env.WEB_SMTP_PORT,
    user: env.WEB_SMTP_USER,
    password: env.WEB_SMTP_PASSWORD,
    from: from.data,
    allowClear: localHosts.has(env.WEB_SMTP_HOST),
    origin: env.WEB_PUBLIC_ORIGIN,
  };
}

export function loadWebEnv(source: NodeJS.ProcessEnv = process.env): WebEnv {
  const env = parseEnv(webEnvSchema, source);
  const origin = env.WEB_PUBLIC_ORIGIN;
  return {
    ...env,
    ...loadAppDatabaseEnv(source),
    accountMail: loadAccountMail(source),
    linkOrigin: origin !== undefined && isLinkOrigin(origin) ? origin : undefined,
    sealer: loadSealer(source),
  };
}
