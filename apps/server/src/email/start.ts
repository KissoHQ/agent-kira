import {
  describeError,
  getMailboxCursor,
  isRefusedMailbox,
  isSignInRefused,
  type MailboxCursor,
  saveMailboxCursor,
} from "@request-agent/core";

import type { ChannelContext } from "../channel.ts";
import type { EmailEnv } from "../config.ts";
import { startEmailAdapter } from "./adapter.ts";
import { imapMailbox, smtpSender } from "./connect.ts";

// Connects the agent to its mailbox.
export async function startEmail(
  { handler, logger, onStop, answersSince, onConnection, onProblem, onAnswer }: ChannelContext,
  env: EmailEnv,
): Promise<void> {
  if (env.EMAIL_TRUST_LOCAL_SENDERS) {
    logger.warn("Every email sender is trusted: only for tests with the local mail server");
  }
  const settings = {
    user: env.EMAIL_USER,
    password: env.EMAIL_PASSWORD,
    address: env.EMAIL_ADDRESS,
    imapHost: env.EMAIL_IMAP_HOST,
    imapPort: env.EMAIL_IMAP_PORT,
    smtpHost: env.EMAIL_SMTP_HOST,
    smtpPort: env.EMAIL_SMTP_PORT,
    secure: env.EMAIL_SECURE,
  };
  const errorLogger = {
    error: (message: string, error: unknown) => {
      logger.error(message, { error: describeError(error) });
    },
  };
  const { db, handle } = handler();
  // Another account or server starts with its own cursor.
  const mailboxName = `imap://${env.EMAIL_USER}@${env.EMAIL_IMAP_HOST}/INBOX`;
  const cursorStore = {
    load: () => getMailboxCursor(db, mailboxName, answersSince),
    save: (cursor: MailboxCursor) => saveMailboxCursor(db, mailboxName, cursor),
  };
  const mailbox = imapMailbox(settings, errorLogger, cursorStore, {
    onConnection,
    onFailure: (error) => {
      onProblem(isRefusedMailbox(error) ? "KEY_REFUSED" : "UNREACHABLE");
    },
  });
  onStop(() => mailbox.close());
  const sender = smtpSender(settings);
  await startEmailAdapter({
    mailbox,
    sender: {
      // Another server than the one that is read: it can refuse the password on its own.
      send: async (email) => {
        try {
          const sent = await sender.send(email);
          onAnswer(undefined);
          return sent;
        } catch (error) {
          if (isSignInRefused(error)) {
            onAnswer("KEY_REFUSED");
          }
          throw error;
        }
      },
    },
    db,
    handle,
    address: env.EMAIL_ADDRESS,
    trust: {
      trustedAuthservId: env.EMAIL_TRUSTED_AUTHSERV_ID,
      trustAllSenders: env.EMAIL_TRUST_LOCAL_SENDERS,
    },
    logger: {
      info: (message) => {
        logger.info(message);
      },
      ...errorLogger,
    },
    onStop,
  });
}
