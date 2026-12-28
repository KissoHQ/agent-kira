// Tells a key that a service refuses, which a person must replace, from a service that does not answer,
// which comes back by itself.

// What Slack answers to a key it does not take, whatever the wait
// (https://docs.slack.dev/reference/methods/auth.test).
const refusedSlackKey = new Set([
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "not_allowed_token_type",
  "missing_scope",
  "no_permission",
  "org_login_required",
  "team_access_not_granted",
]);

export const isRefusedSlackKey = (error: string | undefined): boolean =>
  refusedSlackKey.has(error ?? "");

// The mail server refused the login or the password as an email was sent, and would refuse them again: a
// passing trouble of the server is told by a 4xx answer (RFC 4954).
export function isSignInRefused(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "EAUTH") {
    return false;
  }
  const responseCode = "responseCode" in error ? Number(error.responseCode) : undefined;
  return responseCode === undefined || responseCode >= 500;
}

// Reasons of a mail server that is busy, told in answer to a right password (RFC 5530).
const busyMailbox = new Set(["UNAVAILABLE", "INUSE", "LIMIT", "SERVERBUG"]);

// How imapflow tells that the mail server refused the login or the password.
export function isRefusedMailbox(error: unknown): boolean {
  if (!(error instanceof Error) || !("authenticationFailed" in error)) {
    return false;
  }
  const code = "serverResponseCode" in error ? String(error.serverResponseCode) : "";
  return error.authenticationFailed === true && !busyMailbox.has(code);
}
