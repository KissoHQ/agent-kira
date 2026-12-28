# 005 — Slack connection

- Status: accepted
- Date: 2026-10-28

## Context

Collaborators must be able to drive the system from Slack: create a request, add information, find it, get its status (brief, section 3). The project runs on the development machine, with no public address ([decision 002](002-runtime-and-database.md)). The agent decides which tools to call, its answer is checked by code before it is sent ([decision 009](009-agent-answers.md)), and the tools are bound to the verified sender ([decision 003](003-agent-tools-security.md)).

## How Slack reaches the server

| Option               | Assessment                                                                                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Events API over HTTP | Needs a public URL, so a tunnel on a development machine, and a signature check on every request                                                                                                                                                                         |
| **Socket Mode**      | **Chosen.** The server opens a WebSocket to Slack with an app-level token. Slack documents that events then need no signature check, since the connection is authenticated. Socket Mode apps cannot be listed in the Slack Marketplace, which this project does not need |

## Library

| Option                                                 | Assessment                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mastra channels with `@chat-adapter/slack` 4.43        | Webhook by default, and the agent posts its own text, which [decision 003](003-agent-tools-security.md) and the classification stage rule out. Built on older major versions of the Slack SDKs (`@slack/web-api` 7, `@slack/socket-mode` 2) |
| `@slack/bolt` 5.1                                      | The official framework. It includes Express and OAuth for the HTTP mode, which is not used                                                                                                                                                  |
| **`@slack/socket-mode` 3.2 and `@slack/web-api` 8.10** | **Chosen.** The official building blocks Bolt is made of, MIT. The adapter only needs two event types and six Web API methods                                                                                                               |

## Behavior

- The agent handles mentions, direct messages, and replies in threads it already follows. A message that names the bot in a channel, or in a group conversation, counts as a mention. Other channel messages are acknowledged and ignored, without being stored.
- The files of a message are described (name, type, size) and stay in Slack. A file sent without a text is handled too: the message then says which files came.
- Each message is stored before Slack is acknowledged, and queued before the acknowledgement, so a delivered message is not lost and a failed acknowledgement cannot leave it unhandled. A repeated delivery, including a mention that Slack sends both as a mention and as a channel message, is handled once, thanks to the unique message ID in the database.
- Messages are handled in turn, those of verified members of the organization apart from the others ([decision 007](007-duplicates-and-reliability.md#order-of-the-messages)). A 👀 reaction tells the sender the message is being handled.
- The sender is verified, since the connection is authenticated, except for a member of another Slack organization, such as in a Slack Connect channel. Rights come from the contact linked to the Slack member ID. A member without one is added at their first request or question, and only reaches the requests they made.
- Slack only starts when both tokens are configured, so the server runs without it otherwise.

## Consequences

- No public address, no tunnel, and no signature secret to manage.
- The bot receives every message of the channels it is invited to, but only stores those addressed to it or continuing its threads.
- A message whose handling is interrupted by a restart is taken up at the next start: its answer is sent when it was already written, otherwise the message is handled again.
- Slack closes each connection after some hours. The server opens the next one itself at once and, while Slack refuses it, tries again after 10 seconds, then waits longer each time, up to 5 minutes. The client of Slack can do it (`autoReconnectEnabled`), but in version 3.2 an attempt that Slack refuses fails without anyone to catch it, which stops the whole server. While the connection is lost, `/ready` says that Slack is in error.

## Revision: messages sent while the server is off (December 2026)

Slack delivers an event again [three times over about six minutes](https://docs.slack.dev/apis/events-api/#retries), then gives it up: a message sent during a longer cut never came, and its sender waited for nothing.

| Option                                                                 | Assessment                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The setting **Delayed Events** of the app, a retry each hour for a day | Set by hand in Slack, limited to a day, and not documented for Socket Mode. An event received then lost, such as by a restart while the database was down, would not come back                                 |
| A second server, always on                                             | The server keeps counts in memory and runs once                                                                                                                                                                |
| **Read the conversations again at each connection**                    | **Chosen.** `conversations.history` and `conversations.replies` give what was written since a time kept in the database. A message already stored is recognized by its ID, so reading too much changes nothing |

- The time moves forward only once everything was read and stored. After a failure, the reading starts again; at the first connection, nothing earlier is read.
- A message found this way follows the same path as an event, in the order it was written. Someone who wrote in a thread before they first wrote to the agent there is still not handled.
- The new messages of every channel are read first, then the replies in the threads. All are then handled from the oldest to the newest, whatever their channel: those who wrote first are answered first. In a large workspace, reading the threads can take minutes: what was found is handled after a minute, so a reply found later comes after more recent messages. A conversation that cannot be read does not hold the others.
- `conversations.history` finds a message by its own date, and tells when a thread got its last reply. It gives the newest messages first only when it also gets an end date: without one, its pages go from the oldest to the newest, whatever its page says (tried on 2026-12-27). The server therefore reads the last 10,000 messages of each channel, and reads again the threads with new replies. A thread started before them is read when the agent takes part in it and either it had a message in the last 30 days or its request is still open: each one costs a call, and Slack limits them. Only in a channel that had more than 10,000 messages since are two things not found: a mention written during a cut in such an old thread where the agent never was, and a reply in one silent for 30 days whose request is over.
- Slack documents the team of a sender for an event, not for a message read again. A message found this way is verified in three cases: Slack says that its channel belongs to this workspace only, and always did; an event already showed that its sender is a member; or `users.info` answers that they belong to this workspace. The last one is asked for one person at a time, only when the first two do not tell: the list of the members is never read. Any other message waits for a person.
- After a failure of Slack, only the channels that failed are read again, and the others go on. After one of the database, or when the connection was lost again meanwhile, all are.
- Of a message read again, only the fields the agent uses are kept: Slack adds who replied and who reacted.

## Revision: the app and its keys (December 2026)

An administrator can give the two tokens in the web interface, which opens Slack with the manifest already filled in ([decision 008](008-web-interface.md#revision-the-channels-plugged-in-from-the-pages-december-2026)). The app is now named KIRA, as people call it: `/invite @KIRA`. The apps created before keep their name, and nothing has to change in them.

## Sources

- [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
- [`conversations.history`](https://docs.slack.dev/reference/methods/conversations.history/), [`conversations.replies`](https://docs.slack.dev/reference/methods/conversations.replies/), [`users.conversations`](https://docs.slack.dev/reference/methods/users.conversations/), [`users.info`](https://docs.slack.dev/reference/methods/users.info/), and the scope [`metadata.message:read`](https://docs.slack.dev/reference/scopes/metadata.message.read), read on 2026-12-27
- [`@slack/socket-mode`](https://www.npmjs.com/package/@slack/socket-mode) and [`@slack/web-api`](https://www.npmjs.com/package/@slack/web-api)
- [Mastra Slack channel](https://mastra.ai/docs/channels)
- [Slack `app_mention` event](https://docs.slack.dev/reference/events/app_mention/) and [`message` event](https://docs.slack.dev/reference/events/message/)
