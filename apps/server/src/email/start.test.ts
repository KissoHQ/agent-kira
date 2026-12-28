import {
  type ChannelProblem,
  getMailboxCursor,
  markHandled,
  saveMailboxCursor,
  storeInboundMessage,
} from "@request-agent/core";
import { useServerTestDatabase, useTestDatabase } from "@request-agent/core/testing";
import { expect, it, vi } from "vitest";

import { answered } from "../../test/fake-slack.ts";
import type { ChannelContext } from "../channel.ts";
import type { EmailEnv } from "../config.ts";
import { type CursorStore, imapMailbox, smtpSender } from "./connect.ts";
import { startEmail } from "./start.ts";

vi.mock("./connect.ts");

useTestDatabase();
const getServerDatabase = useServerTestDatabase();

const env: EmailEnv = {
  EMAIL_USER: "agent@requests.example",
  EMAIL_PASSWORD: "secret",
  EMAIL_ADDRESS: "agent@requests.example",
  EMAIL_IMAP_HOST: "imap.requests.example",
  EMAIL_IMAP_PORT: 993,
  EMAIL_SMTP_HOST: "smtp.requests.example",
  EMAIL_SMTP_PORT: 465,
  EMAIL_SECURE: true,
  EMAIL_TRUSTED_AUTHSERV_ID: undefined,
  EMAIL_TRUST_LOCAL_SENDERS: false,
};
const mailboxName = "imap://agent@requests.example@imap.requests.example/INBOX";

const done = () => Promise.resolve();

// The channel started with these servers, and what it tells.
async function start(given: Partial<ChannelContext>, send = () => Promise.reject(new Error())) {
  const stops: (() => unknown)[] = [];
  let fail: ((error: Error) => void) | undefined;
  let cursors: CursorStore | undefined;
  vi.mocked(imapMailbox).mockImplementation((_settings, _logger, store, options) => {
    cursors = store;
    fail = (error) => options?.onFailure?.(error);
    return { watch: done, markSeen: done, close: done };
  });
  vi.mocked(smtpSender).mockReturnValue({ send });
  const problems: ChannelProblem[] = [];
  const answers: (ChannelProblem | undefined)[] = [];
  await startEmail(
    {
      handler: () => ({
        db: getServerDatabase(),
        handle: answered(null),
        stop: () => {},
        close: () => Promise.resolve(),
      }),
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      onStop: (stop) => stops.push(stop),
      answersSince: null,
      leaveToTeam: () => Promise.resolve(true),
      onConnection: () => {},
      onProblem: (problem) => problems.push(problem),
      onAnswer: (problem) => answers.push(problem),
      onLabel: () => {},
      ...given,
    },
    env,
  );
  return {
    problems,
    answers,
    fail: (error: Error) => fail?.(error),
    loadCursor: () => cursors?.load(),
    stop: () => Promise.all(stops.map((stop) => stop())),
  };
}

it("tells a refused password from a mail server that does not answer", async () => {
  const email = await start({});

  email.fail(Object.assign(new Error("Refused"), { authenticationFailed: true }));
  email.fail(new Error("ECONNREFUSED"));

  expect(email.problems).toEqual(["KEY_REFUSED", "UNREACHABLE"]);
  await email.stop();
});

it("tells that the server that sends refuses the password, though the mailbox is read", async () => {
  const db = getServerDatabase();
  const { messageId } = await storeInboundMessage(db, {
    channel: "EMAIL",
    conversationExternalId: "<1@acme.example>",
    externalId: "<1@acme.example>",
    sender: "alice@acme.example",
    bodyText: "Bonjour",
    raw: {
      headers: [],
      recipients: [env.EMAIL_ADDRESS],
      sender: { trust: "VERIFIED", forged: false },
    },
    sentAt: new Date(),
  });
  await markHandled(db, messageId, "Bien reçu.");
  const refused = Object.assign(new Error("Refused"), { code: "EAUTH", responseCode: 535 });

  const email = await start({}, () => Promise.reject(refused));

  await expect.poll(() => email.answers[0]).toBe("KEY_REFUSED");
  await email.stop();
});

it("starts afresh in a mailbox plugged in again, and goes on in one that was not", async () => {
  await saveMailboxCursor(getServerDatabase(), mailboxName, { uidValidity: 1, lastUid: 12 });
  const later = new Date(Date.now() + 60_000);

  const same = await start({});
  const again = await start({ answersSince: later });

  expect(await same.loadCursor()).toEqual(await getMailboxCursor(getServerDatabase(), mailboxName));
  expect(await same.loadCursor()).toMatchObject({ lastUid: 12 });
  expect(await again.loadCursor()).toBeUndefined();
  await Promise.all([same.stop(), again.stop()]);
});
