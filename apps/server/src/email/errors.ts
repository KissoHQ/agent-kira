// A refusal of the mail server that will not change by waiting: a reply code 5xx (RFC 5321, 4.2.1)
// to the recipient or to the message itself, such as an address that does not exist or a message
// refused as spam. 503 only says the commands came in the wrong order, and Gmail answers 550 5.4.5
// when the mailbox of the agent sent its emails of the day: they go out the next day. A refusal of
// the sign-in of the agent is not one of them: it is fixed in the configuration, and the answers
// then go out.
const dailyLimitReached = /^550[- ]5\.4\.5\b/;
const permanentCommands = new Set(["RCPT TO", "DATA"]);

// How nodemailer refuses an address itself, before it asks the mail server.
const refusedAddress = { code: "EENVELOPE", command: "API" };

export function isPermanentSmtpError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("command" in error)) {
    return false;
  }
  const isRefusedAddress = "code" in error && error.code === refusedAddress.code;
  if (isRefusedAddress && error.command === refusedAddress.command) {
    return true;
  }
  if (!("responseCode" in error)) {
    return false;
  }
  const { responseCode, command } = error;
  if ("response" in error && dailyLimitReached.test(String(error.response))) {
    return false;
  }
  return (
    typeof responseCode === "number" &&
    responseCode >= 500 &&
    responseCode < 600 &&
    responseCode !== 503 &&
    typeof command === "string" &&
    permanentCommands.has(command)
  );
}
