# 011 — A web widget, as a third channel of the agent

- Status: accepted
- Date: 2026-10-31

## Context

The P2 bonus of the brief asks for a widget that the client applications embed at the bottom right of their pages. People send a request, report a bug or ask for an evolution, attach a file or a capture of their screen, get a reference, and follow their request later. The widget must have no business logic of its own: like Slack and email, it is an input channel in front of the same agent.

## Options

| Question                                 | Options compared                                                                                                                                                                                        | Chosen                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the API of the widget runs         | A separate process, which would need the agent and its queue; routes of the Mastra server; or its own HTTP server inside the Mastra process, next to the Slack and email adapters                       | **Its own HTTP server in the Mastra process**, on `WIDGET_PORT`. The widget is an adapter like the others, with the same handler, retries and recovery. Revised below                                                                                                                                    |
| How the agent knows who writes           | Every person unverified; a login of the widget itself, which people would not have; or the application, where the person is already signed in, signs their email with a secret it shares with the agent | **Signed identity**: HMAC-SHA256 of the email and an expiry, valid at most 24 hours. Without a signature, the person is unverified, as an unknown email sender                                                                                                                                           |
| How a person finds their request again   | The reference and an email address, which anyone could type; or a random token of the conversation, kept by the browser that sent it                                                                    | **Conversation token**: 32 bytes, computed by the server from a secret of 32 random bytes that the browser draws for its first message, so a message sent again after a lost connection opens the same conversation. Only a hash of the token is stored, so a copy of the database opens no conversation |
| How the screen is captured               | A library that redraws the page, such as html2canvas: a new dependency that misses parts of a page; or the screen capture API of the browser, `getDisplayMedia`, which asks the person what to share    | **`getDisplayMedia`**, with no dependency. The button only appears where the browser offers it; a file can always be attached                                                                                                                                                                            |
| How the answer reaches the widget        | A WebSocket or server-sent events, to push the answer; or the widget asks every 5 seconds while a message waits                                                                                         | **Polling every 5 seconds**, only while the agent works. When the server cannot be reached, the conversation stays on the screen and each new try waits twice as long, up to a minute. The answer takes minutes on a CPU, so a push gains nothing                                                        |
| How the widget stays apart from the page | An iframe, which needs its own page and messages between frames; or a shadow root, which keeps the styles of the page and of the widget apart                                                           | **Shadow root**, in one script with no dependency                                                                                                                                                                                                                                                        |

## How it works

1. The application adds one script tag to its pages, with its project and, for a person signed in, their signed identity. See [`docs/widget.md`](../widget.md).
2. A message is stored with its files, then queued for the agent, like a Slack message. The answer `202` gives the conversation token at once.
3. The agent handles it one message at a time, with the retries and the recovery after a restart of the other channels. Its answer is stored in the conversation.
4. The widget shows the conversation: the messages, the answers of the agent, and the requests its messages created with their status. A request the message was only added to, such as the request of another person that it repeats, is not shown: it is not theirs.
5. A reply in the same conversation keeps the person and the trust of its first message.
6. The reply of a person who is not signed in joins the latest request that this conversation created, and the team looks at it again. An email cannot do that, since anyone can name a thread; here only the browser that holds the token can write. The request of a person who signed in stays out of reach of a reply that is not signed.

## Protections

- **Origins.** The routes answer the browsers of the allowed applications only, `WIDGET_ALLOWED_ORIGINS`.
- **Files** ([OWASP File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)): at most 3 files of 5 MB. The type is read from the first bytes of the file, never from what the browser declares: PNG, JPEG, PDF or UTF-8 text without null bytes. Files are written under random names in `ATTACHMENTS_DIR`, outside the code. The team reads them from the web interface, behind its sign-in. A PNG or JPEG image opens in a tab of its own, since it can run nothing and its type was read from its content. Any other file is a download, and none is shown in a page of the interface.
- **Load.** Beyond 100 messages waiting for the agent, the widget asks people to come back later, since the model takes minutes for each one on a CPU. The people signed in have places of their own (see [the revision of December 2026](#revision-places-of-their-own-december-2026)).
- **Conversation token.** The widget sends it in a header, never in an address: proxies and browsers keep addresses in their logs and history. The answers of the server are marked `no-store`, so no cache keeps a conversation.
- **Text.** The widget sets every text with `textContent`, so nothing the server returns can run in the page.

## Consequences

- The client applications get a support entry point without a business logic of their own.
- A person not signed in can write, but the agent treats them as an unverified sender: the message is filed for a review, and they see the reference and status of the request their message created. Their replies complete that request and change nothing else in it.
- The conversations of a person are kept by their browser: another browser or cleared storage does not list them.
- The widget must be reachable from the browsers of the applications. It listens on this machine only by default, and an HTTPS reverse proxy publishes `WIDGET_PORT`.

## Revision: its own port (November 2026)

The widget first ran as routes of the Mastra server (`registerApiRoute`). Mastra 1.83 hands such a route a new request built from the URL, headers and body, without the connection (`handleCustomRouteRequest` in `@mastra/deployer/dist/server`): every person had the same address, so the limits per address of the widget were shared by everyone, and one busy sender blocked the others. Mastra also reads every JSON body whole before any route (`createContextMiddleware`), so the size limit of the widget came too late. The widget now listens on its own port with `@hono/node-server`, in the same process: it sees the address of each person, and applies its limits before reading a body. Checked by a test that sends from `127.0.0.1` until the limit, then from `::1`, which is still accepted.

## Measures

The whole path was run in headless Chrome on the demo page (`pnpm demo:widget`), signed in as Bruno Leroy, with the real model and the Mastra server:

- The widget opened from its button, without an email field since the person was signed in. A PNG file was attached, and the message was sent as a bug report.
- After 380 seconds, the widget showed the answer of the agent and the request REQ-0013, "Bouton Valider inactif sur la page Commandes", with its status.
- The request was stored as a `BUG` of the PORTAL project, from the widget of the portal, with Bruno Leroy as verified author, the source `WIDGET`, and the file stored with its type read from its content.
- Through the Mastra server, a preflight request from the demo page got its origin back, and one from another site got none.

## Sources

- Mastra 1.79, custom routes: `registerApiRoute`, `server.apiRoutes` and the `cors` of a route in `@mastra/core/dist/server`. Checked on the running server: the CORS rule of the route replaces the default rule
- [MDN, `MediaDevices.getDisplayMedia()`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia): secure context and a user action required
- [MDN, using shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM)
- [RFC 2104, HMAC](https://www.rfc-editor.org/rfc/rfc2104)
- [OWASP File Upload Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html)
- [RFC 6266, `Content-Disposition`](https://www.rfc-editor.org/rfc/rfc6266)

## Revision: the sites given in the web interface (December 2026)

An administrator can add the sites and create the keys in the web interface ([decision 008](008-web-interface.md#revision-the-channels-plugged-in-from-the-pages-december-2026)). They are added to those of the installation, and the widget takes them while it runs: the first site of the web interface must not switch off those already online.

## Revision: places of their own (December 2026)

Seven addresses could fill the 20 waiting places, and four slow clients the 4 places for files: everyone else, clients included, was then told to come back later. A body without an announced size was also read whole, up to 15 MB, before any limit. The options compared:

| Question                                       | Options compared                                                                                                                                                                                  | Chosen                                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| How a client is let in when strangers are many | More places for everyone, which only asks for more addresses; or places of their own for the people signed in, known before the message is read, from their signed identity in a header           | **Places of their own.** The header only gives a place: a message is verified by its own signed fields, as before |
| How long a client may take to send             | The 5 minutes of Node.js for any request, which four clients could use to block the files; a fixed shorter time, which cuts a real upload from a phone; or a time that follows the bytes received | **20 seconds without enough bytes**, at about 250 kbit/s                                                          |
| What a full table of addresses does            | Refuse new addresses, which locks everyone out when someone sends from 10,000 of them; or forget the oldest one                                                                                   | **Forget the oldest one**, first among those that are not limited                                                 |

Strangers can still slow each other down, since nothing tells them apart but their address. The time follows what a client really sends, not the size it announces, and bytes sent fast at first give no time to stay silent later. Node.js still ends any request after 5 minutes. The body is now read by the widget itself (`body.ts`) after the limits: the middleware of Hono reads one without an announced size before the route.
