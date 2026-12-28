// Errors of chat.postMessage that come from where the answer goes, and stay whatever the wait
// (https://docs.slack.dev/reference/methods/chat.postMessage): the channel was deleted or archived,
// the bot was removed from it, or posting there is not allowed. An error of the token is not one of
// them: it is fixed in the configuration, and the answers then go out after a restart.
const permanentErrors = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "cannot_reply_to_message",
  "posting_to_channel_denied",
  "messages_tab_disabled",
  "ekm_access_denied",
  "no_permission",
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_thread_locked",
  "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel",
  "msg_blocks_too_long",
  "no_text",
]);

// Errors of the methods that read a conversation, when it cannot be read whatever the wait
// (https://docs.slack.dev/reference/methods/conversations.replies): it is gone, the agent left it, its
// thread was deleted, or it is of a kind the app has no right to read, such as a group conversation.
const unreadableErrors = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "thread_not_found",
  "missing_scope",
  "access_denied",
  "no_permission",
  "channel_is_limited_access",
  "method_not_supported_for_channel_type",
]);

// Errors of users.info when Slack will not tell who this person is, whatever the wait
// (https://docs.slack.dev/reference/methods/users.info).
const unknownPersonErrors = new Set([
  "user_not_found",
  "user_not_visible",
  "missing_scope",
  "access_denied",
  "ekm_access_denied",
  "no_permission",
  "team_access_not_granted",
]);

// The code of @slack/web-api for an error that Slack itself returned.
const platformError = "slack_webapi_platform_error";

// The name Slack gives to its refusal, or undefined for another failure, such as one of the network.
export function refusalOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error) || !("data" in error)) {
    return undefined;
  }
  const { code, data } = error;
  return code === platformError &&
    typeof data === "object" &&
    data !== null &&
    "error" in data &&
    typeof data.error === "string"
    ? data.error
    : undefined;
}

export const isPermanentSlackError = (error: unknown): boolean =>
  permanentErrors.has(refusalOf(error) ?? "");

export const isUnreadableHere = (error: unknown): boolean =>
  unreadableErrors.has(refusalOf(error) ?? "");

export const isUnknownPerson = (error: unknown): boolean =>
  unknownPersonErrors.has(refusalOf(error) ?? "");

export const isMissingRight = (error: unknown): boolean => refusalOf(error) === "missing_scope";
