# Web widget

The widget lets the people of a client application write to the agent from the application itself: ask a question, report a bug or ask for an evolution, with files or a capture of their screen. They see the answer of the agent, the reference of their request and its status, and can reply in the same conversation. The choices behind it are recorded in [decision 011](decisions/011-web-widget.md).

The widget has no business logic: it sends what the person writes to the server, and shows what the server answers. The agent handles a widget message like a Slack message or an email.

## Adding a site in the web interface

Under Administration → Canaux → Widget, an administrator adds the address of a site and its project, copies the code to put on its pages, and creates the key of the project with a notice for the developer of the site. The key is shown once. A site is allowed within seconds, without a restart, but for the first one, which starts the widget. This needs `SETTINGS_SECRET` for the keys, and `WIDGET_PUBLIC_ORIGIN`, such as `https://widget.example.com`, to write the code ([decision 008](decisions/008-web-interface.md#revision-the-channels-plugged-in-from-the-pages-december-2026)).

## Configuration of the server

The sites can also be set by the installation. The widget allows those of both. For a project with a key in both, the one of the web interface counts.

| Variable                      | Role                                                                                                                                                                                                                                                       | Example value                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `WIDGET_ALLOWED_ORIGINS`      | Origins of the applications that embed the widget, separated by commas. Without a site here or in the web interface, the server runs without the widget                                                                                                    | `https://portal.example.com`                               |
| `WIDGET_IDENTITY_SECRETS`     | Optional. One secret per project, `PROJECT=secret` separated by commas, each at least 32 characters and given only to the application of that project, to sign the identity of the person signed in. A project without a secret has only unverified people | `PORTAL=` followed by the output of `openssl rand -hex 32` |
| `ATTACHMENTS_DIR`             | Absolute path of the folder where the files people attach are written. The web interface of the team uses the same folder to download and delete them                                                                                                      | `/var/lib/request-agent/attachments`                       |
| `WIDGET_ATTACHMENTS_QUOTA_MB` | Optional. Most space the attached files may take, in megabytes. Beyond, files are refused and messages without files are still taken                                                                                                                       | `2048` (default)                                           |
| `WIDGET_TRUST_PROXY`          | Optional. `true` only behind a reverse proxy that adds the address of the person to `X-Forwarded-For`, so the limits below count people and not the proxy                                                                                                  | `false` (default)                                          |
| `WIDGET_HOST`, `WIDGET_PORT`  | Optional. Address and port the widget listens on, apart from `/health` and `/ready` of the server. Only this machine by default; `0.0.0.0` in a container                                                                                                  | `127.0.0.1` and `4113` (default)                           |

Restart the server after changing them. The log shows `Widget listening on 127.0.0.1:4113`.

The widget listens on its own port, apart from `/health` and `/ready` of the server. Its own server sees the address of each person and applies its size limit before reading a body. It first ran as routes of the Mastra server, which could do neither ([decision 011](decisions/011-web-widget.md)).

## Embedding the widget

Add one script tag to the pages of the application:

```html
<script
  src="https://widget.example.com/widget/widget.js"
  data-project="PORTAL"
  data-user-email="bruno.leroy@globex.example"
  data-user-expires="1793489724"
  data-user-signature="…"
  defer
></script>
```

- `data-project` is the key of the project of the application. It identifies the project of the messages when the project has a widget channel (`project_channels`, channel `WIDGET`, the project key as external ID).
- The three `data-user-` attributes tell who is signed in. Leave them out for a visitor who is not signed in: the widget then asks for their email address, and the agent treats them as unverified.

## Signing the identity of the person

The server of the application, never the browser, computes the signature for the person signed in, each time it renders a page:

- `email`: the address of the person, in lower case;
- `email` must be an address that the application verified, such as with a confirmation link: the person who has it sees the requests made with it;
- `expires`: a Unix time in seconds, at most 24 hours ahead;
- `signature`: the HMAC-SHA256, in hexadecimal, of the email, a line break, the project key in capitals, a line break and the expiry, with the secret of that project in `WIDGET_IDENTITY_SECRETS`.

In Node.js, for the PORTAL project:

```js
import { createHmac } from "node:crypto";

const email = user.email.trim().toLowerCase();
const project = "PORTAL";
const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
const signature = createHmac("sha256", process.env.PORTAL_WIDGET_SECRET)
  .update(`${email}\n${project}\n${expires}`)
  .digest("hex");
```

The agent then recognizes the person, as for an email whose sender is verified. In the widget, the agent knows only the project of the site: it answers about the requests that this person made for that project, and with the help articles of that project. The person is unverified, and their message filed for a review, when:

- the signature is missing, wrong or expired;
- it was made with the secret of another project, so an application cannot vouch for the people of another client;
- the team added the person, but not to the project of the application, or disabled them.

A person the team did not add is recognized too: the agent adds them to the contacts at their first request or question, and they keep the limits of the strangers until the team saves their contact.

The widget signs every message again with the attributes of the page, replies included. A reply without a valid signature for the same person is unverified, even in a conversation that started verified: someone else on the same computer cannot write in their name. Each person signed in has their own list of conversations in the browser.

## What the person can do

- **Open the widget** from its round bubble at the bottom right of the page, which shows "Besoin d'aide ?" on hover.
- **Send a message**, choosing "Question", "Bug" or "Évolution". The choice is sent as the subject of the message, which the classifier reads.
- **Attach files**, chosen or dropped on the form: at most 3 files of 5 MB, PNG, JPEG, PDF or plain text. The type is checked from the content of the file.
- **Capture the screen**, where the browser offers it: the browser asks which screen, window or tab to share, and the widget keeps one image. The page must be served over HTTPS, or from `localhost`.
- **Follow the conversation**: the answer of the agent arrives after a few minutes, and the widget shows it, with the reference and status of the request, which stay in sight while the messages scroll. The status follows the team: it is read again about once a minute while the conversation is seen, and as soon as the person comes back to it. "Mes demandes" lists the conversations sent from this browser.
- **Reply** in the same conversation, as in an email thread. The reply of a person who is not signed in is added to the request of the conversation, whatever it says: "Nouvelle demande" is for something else. An unverified reply in the conversation of a person who signed in gets a request of its own.

## API

The script uses these routes of the widget server. They need no session, and only answer the browsers of the sites allowed in `WIDGET_ALLOWED_ORIGINS` or in the web interface.

| Route                                | Role                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /widget/widget.js`              | The script of the widget                                                                                                                                                        |
| `POST /widget/messages`              | A new message, as `multipart/form-data`: `kind`, `text`, `email`, optional `id`, `expires`, `signature`, `project` and `files`. Answers `202` with the conversation token       |
| `GET /widget/conversation`           | The messages, the answers of the agent, the requests created with their status as a sentence (`status`) and as a code (`statusCode`), and whether a message waits for the agent |
| `POST /widget/conversation/messages` | A reply: `text`, optional `id` and `files`, and the `email`, `expires` and `signature` of the person signed in. It keeps the person of the conversation                         |

`id` is a secret of 64 hexadecimal digits that the browser draws for each message. When the connection is lost before the answer, the widget sends the same message with the same `id`: the server recognizes it, keeps one message and gives the same token.

The token is the only key to a conversation: the widget keeps it in the storage of the browser, and sends it in the `X-Widget-Conversation` header, never in an address, which the logs of a proxy keep. A conversation without a message for 90 days is closed to its token: the routes answer `404`, and its requests stay in the web interface of the team. The former addresses, `/widget/conversations/<token>` and `/widget/conversations/<token>/messages`, still answer the pages that were open during the update: the next version removes them.

## Limits of use

The routes are public, so each sender gets a share of the server. A person signed in is counted by their email, since a whole company can share one address, and has places that strangers never take: the script sends their signed identity in the `X-Widget-Identity` header, checked before the message is read. Anyone else is counted by their network address. An IPv6 client is counted by its `/64` network, which one person usually holds whole, and an IPv4 address written as IPv6 as the IPv4 address:

| Limit                                         | Value                                                                                                                             | Answer beyond it                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Messages sent by one sender                   | 10 every 10 minutes                                                                                                               | `429`, with `Retry-After`                                       |
| Messages of one sender waiting for the agent  | 3                                                                                                                                 | `429`: "Vos messages précédents sont en cours de traitement…"   |
| Messages waiting for the agent, in total      | 100 of people signed in, 100 of strangers                                                                                         | `503`: "Le service reçoit beaucoup de demandes…"                |
| Size of a message with its files              | 3 files of 5 MB. The script refuses a larger file when it is chosen, and the server reads the announced size before anything else | `413`: "Les fichiers sont trop volumineux…"                     |
| Messages with files received at the same time | 4 of people signed in, 4 of strangers, then 50 waiting for each. A message without files does not wait for them                   | `503`                                                           |
| Time to send a message                        | 10 seconds, and 1 more for each 64 KB                                                                                             | `408`: "L'envoi a été interrompu…"                              |
| Reads of conversations by one address         | 1,500 every 5 minutes: 25 conversations that wait for the agent, or 300 already answered                                          | `429`, with `Retry-After`                                       |
| Space taken by the files                      | `WIDGET_ATTACHMENTS_QUOTA_MB`, files deleted `ATTACHMENT_RETENTION_DAYS` (7) after their request is over, or by an administrator  | `503`: "Les fichiers ne peuvent pas être reçus pour le moment…" |

These counts are kept in memory: the server runs as one process.

## Trying it locally

1. Set the three variables in `.env`, with `http://localhost:4114` as allowed origin, then start the agent with `pnpm agent` and the server with `pnpm dev`.
2. Start the demo page, the orders page of a fictitious customer portal, signed in as Bruno Leroy:

   ```bash
   pnpm demo:widget
   ```

   Use `--email` for another contact, or `--anonymous` for a visitor who is not signed in.

3. Open `http://localhost:4114` in Chrome or Firefox and click the bubble at the bottom right.
4. The request appears in the web interface of the team with the source "Widget", and its files are on its page: an image opens in a new tab, any other file is downloaded.

## Limits

- The widget listens on this machine only by default. To embed it in an application on another machine, serve `WIDGET_PORT` over HTTPS behind a reverse proxy, with `WIDGET_TRUST_PROXY=true`. `/health` and `/ready` of the server stay on this machine, and the agent is reached by the server only.
- The conversations of a person are known to the browser that sent them: another browser or cleared storage does not list them.
- Screen capture is not available on phones: a file can be attached instead.
