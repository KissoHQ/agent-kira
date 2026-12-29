# agent-kira

Multi-channel AI agent that centralizes requests about the company's projects. It receives messages from Slack and from a dedicated mailbox, understands them, classifies them and stores them as structured requests that can be found, followed and updated. The agent is built with [eve](https://github.com/vercel/eve) and runs on a local language model through [Ollama](https://ollama.com), or on a model of the OpenAI API.

## Status

The P0 and P1 scope of the brief is in place: the Slack and Email channels, the agent and its classification, the structured storage with its history, duplicate detection, human validation and the web interface of the team. Of the bonuses, the web widget (P2) and the per-project knowledge base, with answers to support questions (P3), are in place too. The three scenarios, Email → Agent → Request, Slack → Agent → Request and Widget → Agent → Request, are described step by step in [`docs/demo.md`](docs/demo.md).

| Feature                                                       | Priority | Status      |
| ------------------------------------------------------------- | -------- | ----------- |
| Monorepo, TypeScript, lint, format and test tooling           | —        | Done        |
| eve agent connected to a local Ollama model                   | P0       | Done        |
| Local PostgreSQL database                                     | P0       | Done        |
| Data model and structured storage with history and provenance | P0       | Done        |
| Typed tools (create, update, find, list, status, search)      | P0       | Done        |
| Classification and uncertainty handling                       | P0       | Done        |
| Slack integration                                             | P0       | Done        |
| Email integration                                             | P0       | Done        |
| Email conversations, duplicates, human validation             | P1       | Done        |
| Web interface to consult and review requests                  | P1       | Done        |
| Embeddable web widget, with files and screen captures         | P2       | Done        |
| Answers to questions about requests                           | P3       | Done        |
| Per-project knowledge base and RAG                            | P3       | Done        |
| Integration with code repositories                            | P3       | Not planned |

## Architecture at a glance

```mermaid
flowchart LR
    Slack["Slack<br/>Socket Mode"] --> Handler["Message handler<br/>apps/server"]
    Email["Email<br/>IMAP and SMTP"] --> Handler
    Widget["Web widget<br/>in the client applications"] --> Handler
    Handler --> Classifier["Classifier<br/>packages/core"]
    Classifier --> Model["Language model<br/>Ollama, or an API of the OpenAI kind"]
    Handler --> Agent["Request agent<br/>apps/agent, built with eve"]
    Agent --> Model
    Agent --> Tools["Request tools<br/>built for each message"]
    Tools --> Core["Business core<br/>packages/core"]
    Web["Web interface<br/>apps/web"] --> Core
    Core --> Postgres[("PostgreSQL<br/>Docker")]
```

The business core holds the data model and the request operations, with no dependency on any channel. Slack, Email and the web widget are input adapters in front of the same agent: each one stores the message received, tells whether the channel verified its sender, and hands it to the message handler. The data model is described in [`docs/data-model.md`](docs/data-model.md). The web interface is a separate process that uses the business core directly, without the agent: the team signs in to consult every request and to validate the decisions of the agent.

Each message is first classified by a separate call to the model, which gives its type, priority, title and summary, with a confidence read from the model's token probabilities. A request waits for a human review when this confidence is low, when its project is unclear or when its sender is unverified. How a message is handled, the types and the measured quality are described in [`docs/agent.md`](docs/agent.md).

The agent works only through thirteen typed tools: `identify_contact`, `identify_project`, `create_request`, `request_clarification`, `update_request`, `find_request`, `list_project_requests`, `list_my_requests`, `get_request_status`, `add_message_to_request`, `search_requests`, `forward_to_team` and `search_knowledge_base`, which finds the help articles of the sender's projects by meaning ([decision 010](docs/decisions/010-knowledge-base.md)). Every message is written by someone outside the system, so the design assumes a message can try to manipulate the model, and limits what it can obtain:

- The agent runs in its own process, which only the server reaches, on the internal network and with a password. The tools are built for each message, bound to the sender that the server verified: neither the model nor a client can change who they act for. The agent has no tool to run code, read files or reach the web.
- What a verified sender reaches depends on the channel. By email: the requests they made. In the widget: the requests they made about the project of the site they are on. On Slack, the workspace of the team: the requests they made, and all those of the projects they work on. Any other request answers "not found". They also read the help articles of their projects, and in the widget only those of the site. A sender changes only the requests they made, and a person of the team then checks the change. An unverified sender only gets the tools to file the message, which then waits for a human review. A person whose channel proved who they are is added to the contacts at their first request or question, with no project and no client: they reach the requests they made, and keep the limits of the strangers until the team saves their contact.
- Text that other people wrote, such as the title of another person's request, reaches the model marked as data, like the message itself.
- The project is identified by fixed rules before the model runs: a channel dedicated to a project, then a project key written in the message, then the only project of the sender. When several projects remain possible, the result is ambiguous and the model cannot pick one at random.
- The model makes at most 8 steps per message, within a time limit, tool inputs have bounded sizes, a message is filed only once, and every change is written to the request history.
- The agent writes the answer, and the code checks it before it is sent: no request that no tool returned, no codes, no promise that nobody keeps, no false claim that a question was passed to the team, no link that neither the sender nor a help article gave. When no answer passes, the code writes it from what the tools did. A question the data cannot answer is passed to the team, and a message the agent leaves unhandled is filed for a review, so none is lost.
- Each part connects to the database with its own restricted role. The server and the agent use `request_agent_server`: it cannot read or write the accounts of the team, change what a message said, change a contact, nor delete anything. Of a new contact, it only writes the identity that the channel proved. The web interface uses `request_agent_app`, which cannot change the schema or rewrite the history, and only deletes the links between contacts or channels and projects, the sites of the widget, and a contact without any request or message. The daily purge uses `request_agent_purge`, which deletes what is too old and can read no message. Their passwords are sent to the database as SCRAM-SHA-256 verifiers, never in clear.

The parts of the system, the path of a message and how to add a channel are described in [`docs/architecture.md`](docs/architecture.md). The reasons behind the main technical choices are recorded in [`docs/decisions/`](docs/decisions/).

## Prerequisites

| Tool    | Version | Notes                                                                                      |
| ------- | ------- | ------------------------------------------------------------------------------------------ |
| Node.js | 26.12.1 | Pinned in `.nvmrc`. Installing it with [nvm](https://github.com/nvm-sh/nvm) is recommended |
| pnpm    | 12.15.0 | Pinned in `package.json` (`packageManager`)                                                |
| Ollama  | 0.40.11 | Version tested. Older versions can refuse recent models (0.40.3 does)                      |
| Docker  | 29.1.3  | Version tested, with Docker Compose 2.40.3. Runs the database                              |

The `ornith:9b` model takes 5.6 GB and needs about 6 GB of free RAM. The embedding model of the knowledge base, `qwen3-embedding:0.6b`, takes 1.2 GB more once loaded. It runs on the CPU when no GPU is available, which makes each answer take 2 to 7 minutes, as measured on the development machine.

## Installation

```bash
git clone git@github.com:KissoHQ/agent-kira.git
cd agent-kira

nvm install 26.12.1
nvm use
npm install -g pnpm@12.15.0

pnpm install

ollama pull ornith:9b
ollama pull qwen3-embedding:0.6b
```

## Configuration

One file, at the root, configures the whole project. It is created from its template and never committed:

```bash
cp .env.example .env
```

| Variable                                                                   | Role                                                                                                                                                                                                                                                          | Example value                                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                                                        | Password of the `request_agent` database user, used by Docker Compose                                                                                                                                                                                         | `change-me`                                                                      |
| `POSTGRES_PORT`                                                            | Port of the database on the machine (localhost only)                                                                                                                                                                                                          | `5433`                                                                           |
| `DATABASE_URL`                                                             | Connection to the development database, as its owner. Used by the migrations and the demo data                                                                                                                                                                | `postgresql://request_agent:change-me@127.0.0.1:5433/request_agent`              |
| `APP_DATABASE_URL`                                                         | Connection used by the application, with the restricted `request_agent_app` role                                                                                                                                                                              | `postgresql://request_agent_app:change-me-too@127.0.0.1:5433/request_agent`      |
| `SERVER_DATABASE_URL`                                                      | Connection used by the server and the agent, with the `request_agent_server` role, which has fewer rights still                                                                                                                                               | `postgresql://request_agent_server:change-me-three@127.0.0.1:5433/request_agent` |
| `PURGE_DATABASE_URL`                                                       | Connection used by the daily purge, with the `request_agent_purge` role, which deletes what is too old and can read no message                                                                                                                                | `postgresql://request_agent_purge:change-me-four@127.0.0.1:5433/request_agent`   |
| `TEST_DATABASE_URL`                                                        | Connection to the test database. Its name must end with `_test`                                                                                                                                                                                               | `postgresql://request_agent:change-me@127.0.0.1:5433/request_agent_test`         |
| `OLLAMA_BASE_URL`                                                          | Ollama API endpoint, needed only when the chat or the embedding model is on Ollama. Must end with `/api`                                                                                                                                                      | `http://127.0.0.1:11434/api`                                                     |
| `MODEL_PROVIDER`                                                           | Optional. Where the chat model of the classifier and the agent runs: `ollama`, or `openai` for any API that follows the OpenAI one                                                                                                                            | `ollama` (default)                                                               |
| `OLLAMA_MODEL`                                                             | Model used by the classifier and the agent with Ollama. It must be pulled first                                                                                                                                                                               | `ornith:9b`                                                                      |
| `OPENAI_API_KEY`, `OPENAI_MODEL`                                           | With `MODEL_PROVIDER=openai`: model of the service and, if it asks for one, its secret key                                                                                                                                                                    | `sk-…`, `gpt-6-sol`                                                              |
| `OPENAI_BASE_URL`                                                          | Optional. Address of the service. It must return the token probabilities (`logprobs`)                                                                                                                                                                         | `https://api.openai.com/v1` (default)                                            |
| `OLLAMA_EMBEDDING_MODEL`                                                   | Optional. Ollama model of the knowledge base and of the search for duplicates, with vectors of 1024 numbers. It must be pulled first                                                                                                                          | `qwen3-embedding:0.6b` (default)                                                 |
| `EMBEDDING_PROVIDER`                                                       | Optional. Where the embedding model runs: `ollama`, or `openai` for any API that follows the OpenAI embeddings one                                                                                                                                            | `ollama` (default)                                                               |
| `EMBEDDING_MODEL`, `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`               | With `EMBEDDING_PROVIDER=openai`: model (it must return 1024 numbers), address and, if the service asks for one, key                                                                                                                                          | `text-embedding-3-small`                                                         |
| `AGENT_PASSWORD`                                                           | Password the server gives to call the agent, which runs in its own process. At least 32 characters                                                                                                                                                            | output of `openssl rand -hex 32`                                                 |
| `AGENT_URL`                                                                | Optional. Address of the agent, as the server reaches it                                                                                                                                                                                                      | `http://127.0.0.1:4120` (default)                                                |
| `SERVER_HOST`, `SERVER_PORT`                                               | Optional. Address and port of `/health` and `/ready` of the server. Keep them on this machine                                                                                                                                                                 | `127.0.0.1`, `4111` (default)                                                    |
| `OLLAMA_API_KEY`                                                           | Optional. Bearer token of an authenticating proxy in front of a remote Ollama                                                                                                                                                                                 | —                                                                                |
| `LOG_LEVEL`                                                                | Optional. Level of the logs of the server: `debug`, `info`, `warn` or `error`                                                                                                                                                                                 | `info` (default)                                                                 |
| `CLASSIFICATION_REVIEW_THRESHOLD`                                          | Optional. Below this confidence, from 0 to 1, a request waits for a human review. The default suits the model: `0.8` with Ollama, `0.99` with `MODEL_PROVIDER=openai`, as [measured](docs/agent.md#measuring-the-classifier) with `ornith:9b` and `gpt-6-sol` | `0.99`                                                                           |
| `SETTINGS_SECRET`                                                          | Optional. Encrypts the keys that an administrator gives in the web interface, for the server and the web interface. At least 32 characters. Without it, the pages take no key                                                                                 | output of `openssl rand -hex 32`                                                 |
| `SLACK_BOT_TOKEN`                                                          | Optional. Bot token of the Slack app. Without the two Slack tokens, here or in the web interface, the server runs without Slack                                                                                                                               | `xoxb-…`                                                                         |
| `SLACK_APP_TOKEN`                                                          | Optional. App-level token with the `connections:write` scope, for Socket Mode                                                                                                                                                                                 | `xapp-…`                                                                         |
| `LOCAL_MAIL_USER`, `LOCAL_MAIL_PASSWORD`                                   | Login and password of the agent's mailbox on the local mail server, used by Docker Compose. Never a real password                                                                                                                                             | `agent`, `change-me-mail`                                                        |
| `LOCAL_MAIL_IMAP_PORT`, `LOCAL_MAIL_SMTP_PORT`                             | Optional. Ports of the local mail server on the machine (localhost only). They stay the same when the agent uses Gmail                                                                                                                                        | `3143`, `3025` (default)                                                         |
| `EMAIL_IMAP_HOST`, `EMAIL_IMAP_PORT`, `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT` | Servers of the agent's mailbox. Without any `EMAIL_` setting, the server runs without email                                                                                                                                                                   | `127.0.0.1`, `3143`, `127.0.0.1`, `3025` (local mail server)                     |
| `EMAIL_USER`, `EMAIL_PASSWORD`                                             | Login and password of the mailbox. On the local mail server, the same as `LOCAL_MAIL_USER` and `LOCAL_MAIL_PASSWORD`                                                                                                                                          | `agent`, `change-me-mail`                                                        |
| `EMAIL_ADDRESS`                                                            | Address the agent receives and answers from                                                                                                                                                                                                                   | `agent@requests.example`                                                         |
| `EMAIL_SECURE`                                                             | `true` to connect with TLS, as real mail servers require. Defaults to `true`                                                                                                                                                                                  | `false` (local mail server)                                                      |
| `EMAIL_TRUSTED_AUTHSERV_ID`                                                | Optional. Name of the receiving server in its `Authentication-Results` header. Without it, no sender is verified                                                                                                                                              | `mx.google.com`                                                                  |
| `EMAIL_TRUST_LOCAL_SENDERS`                                                | Optional, local tests only: every sender counts as verified. Refused for a mailbox that is not on this machine                                                                                                                                                | `true`                                                                           |
| `TEST_EMAIL_USER`, `TEST_EMAIL_PASSWORD`                                   | Mailbox of the tests, on the local mail server, even when the agent uses Gmail. The tests empty it                                                                                                                                                            | `agent-test`, `change-me-mail-test`                                              |
| `TEST_EMAIL_HOST`, `TEST_EMAIL_IMAP_PORT`, `TEST_EMAIL_SMTP_PORT`          | Optional. Server of the tests' mailbox, by default the local mail server                                                                                                                                                                                      | `127.0.0.1`, `3143`, `3025`                                                      |
| `WEB_HOST`, `WEB_PORT`                                                     | Optional. Address and port of the web interface. Open it to the network only behind HTTPS                                                                                                                                                                     | `127.0.0.1`, `4112` (default)                                                    |
| `WIDGET_ALLOWED_ORIGINS`                                                   | Optional. Origins of the applications that embed the widget, separated by commas. Without it, the server runs without the widget                                                                                                                              | `http://localhost:4114` (demo page)                                              |
| `WIDGET_PUBLIC_ORIGIN`                                                     | Optional. Origin of the widget as the browsers reach it. The web interface writes it in the code to copy on a site                                                                                                                                            | `https://widget.example.com`                                                     |
| `WIDGET_IDENTITY_SECRETS`                                                  | Optional. One secret per project, `PROJECT=secret`, given only to the application of that project, to sign the identity of the person signed in                                                                                                               | `PORTAL=` followed by the output of `openssl rand -hex 32`                       |
| `ATTACHMENTS_DIR`                                                          | Absolute path of the folder of the files attached through the widget. Used by the web interface to download and delete them                                                                                                                                   | `/home/you/request-agent-attachments`                                            |
| `ATTACHMENT_RETENTION_DAYS`                                                | Optional. Days the daily purge keeps the attached files once their request is resolved or closed                                                                                                                                                              | `7` (default)                                                                    |
| `WIDGET_ATTACHMENTS_QUOTA_MB`                                              | Optional. Most space the files of the widget may take, in megabytes                                                                                                                                                                                           | `2048` (default)                                                                 |
| `WIDGET_TRUST_PROXY`                                                       | Optional. `true` only behind a reverse proxy that adds the address of the person to `X-Forwarded-For`                                                                                                                                                         | `false` (default)                                                                |
| `WEB_TIME_ZONE`                                                            | Optional. Time zone of the dates shown in the web interface and told to the agent, as an IANA name                                                                                                                                                            | `Europe/Paris` (default)                                                         |
| `WEB_TRUST_PROXY`                                                          | Optional. `true` only behind a reverse proxy that adds the address of the person to `X-Forwarded-For`                                                                                                                                                         | `false` (default)                                                                |
| `WEB_PUBLIC_ORIGIN`                                                        | Optional. Origin of the interface behind a reverse proxy; forms are only accepted from it, and the links sent by email start with it                                                                                                                          | `https://kira.example.com`                                                       |
| `WEB_ADMIN_EMAIL`                                                          | Optional. The only email that can create the first administrator, from the sign-in page                                                                                                                                                                       | `dana.support@team.example`                                                      |
| `WEB_SMTP_HOST`, `WEB_SMTP_USER`, `WEB_SMTP_PASSWORD`                      | Optional, set together with `WEB_PUBLIC_ORIGIN`. Mailbox that sends the links of the accounts: first administrator, invitations and forgotten passwords. The agent does not read it                                                                           | `smtp.gmail.com`, its address and an app password                                |
| `WEB_SMTP_PORT`, `WEB_SMTP_FROM`                                           | Optional. Port of that server, with TLS from the start on 465 and STARTTLS on the others, and the address the emails come from                                                                                                                                | `587` and `WEB_SMTP_USER` (defaults)                                             |

Set a password of your choice, and use the same password and port in `DATABASE_URL` and `TEST_DATABASE_URL`. Docker Compose refuses to start the database without a password. This password is applied only when the database is created, at the first start: changing it later has no effect on the existing database.

Choose other passwords, of printable ASCII characters, for `APP_DATABASE_URL`, `SERVER_DATABASE_URL` and `PURGE_DATABASE_URL`. `pnpm db:migrate` applies them to the `request_agent_app`, `request_agent_server` and `request_agent_purge` roles each time it runs, so they can be changed later.

The server refuses to start and names the faulty variable when one of them is missing or invalid.

## Running

Start the database and the local mail server. The command waits until they are started:

```bash
pnpm db:up
```

The database keeps its data in a Docker volume. `pnpm db:down` stops both without deleting it. The local mail server keeps emails in memory only.

Create the tables and the three restricted roles, then insert the fictitious demo data. Both commands can be run again safely:

```bash
pnpm db:migrate
pnpm db:seed
```

Ollama must be running. Start it in a separate terminal if it is not already running as a service:

```bash
ollama serve
```

The agent runs in its own process. Build it, then start it in a separate terminal. It listens on `127.0.0.1:4120`, where the server reaches it with `AGENT_PASSWORD`:

```bash
pnpm build
pnpm agent
```

Build it again after a change in `apps/agent` or in the business core. Then start the server, with reload on file changes:

```bash
pnpm dev
```

`pnpm start` starts it without reload. The server answers `/health` and `/ready` on `127.0.0.1:4111`, and the widget listens apart, on `WIDGET_PORT` (4113). The agent answers only its internal route, with its password: eve's own API is removed.

## Deployment

KIRA runs on one server with Docker Compose, from `compose.production.yaml`: the database, a step that applies the migrations, the server, the agent, the web interface and the daily purge. Their images are built from `Dockerfile` and run as an unprivileged user, with no right of the system, and write in their volumes only. Ollama runs apart, on a machine with enough memory, ideally with a GPU: on a CPU, an answer takes from 2 to 8 minutes.

The web interface (port 4112) and the widget (port 4113) open no port of the server: a reverse proxy reaches them through the network of Docker and serves them over HTTPS. `/health` and `/ready` of the server, on port 4111, listen inside its container only. The agent, on port 4120, is not reached from outside the network of Docker, and answers the messages of the server only, by its password; it needs no domain. KIRA needs, besides the server:

- two domain names, such as `kira.example.com` for the web interface and `widget.example.com` for the widget, each with a DNS `A` record to the address of the server, created before the HTTPS certificates are requested;
- ports 80 and 443 of the server open from the Internet, for the reverse proxy and its certificates;
- ports 993 and 587 open from the server to the Internet, to read and send emails. Hosting companies often block 25 and 465, which KIRA does not need;
- the model services: Ollama reachable at `OLLAMA_BASE_URL` with the models of [Installation](#installation), or an API of the OpenAI kind for the chat model (`MODEL_PROVIDER=openai`) and the embeddings (`EMBEDDING_PROVIDER=openai`). Neither needs the other, and Ollama is not needed when both are on an API.

### Settings

These variables differ from a local install. Everything else comes from `.env.example`:

| Variable                                                                        | Value on the server                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`, `APP_DATABASE_URL`, `SERVER_DATABASE_URL`, `PURGE_DATABASE_URL` | Host `postgres:5432`, the database service of the Compose file, such as `postgresql://request_agent_app:…@postgres:5432/request_agent`                                                                                               |
| `POSTGRES_PASSWORD`                                                             | A new random value, also written in `DATABASE_URL`. It only counts when the database is created: to change it later, see [Updating](#updating)                                                                                       |
| `OLLAMA_BASE_URL`, `OLLAMA_API_KEY`                                             | Address of Ollama as the containers reach it, and the key of the proxy in front of it, if any                                                                                                                                        |
| `MODEL_PROVIDER`, `OPENAI_*`, `EMBEDDING_*`                                     | `openai` and the address, model and key (if any) of the service, to run the chat or the embedding model there instead of in Ollama                                                                                                   |
| `AGENT_PASSWORD`                                                                | A new random value, such as the output of `openssl rand -hex 32`, never the one of a local install                                                                                                                                   |
| `WEB_PUBLIC_ORIGIN`, `WEB_TRUST_PROXY`                                          | Address of the interface, such as `https://kira.example.com`, and `true`                                                                                                                                                             |
| `WEB_ADMIN_EMAIL`, `WEB_SMTP_*`                                                 | The email of the first administrator, and the mailbox that sends the links of the accounts (see [First administrator](#first-administrator))                                                                                         |
| `SETTINGS_SECRET`                                                               | A new random value, such as the output of `openssl rand -hex 32`: an administrator then plugs in Slack, the mailbox and the widget in the web interface (see [Channels](#channels))                                                  |
| `WIDGET_PUBLIC_ORIGIN`, `WIDGET_TRUST_PROXY`                                    | Address of the widget, such as `https://widget.example.com`, and `true`                                                                                                                                                              |
| `SLACK_*`, `EMAIL_*`, `WIDGET_ALLOWED_ORIGINS`, `WIDGET_IDENTITY_SECRETS`       | Removed when the channels are set in the web interface. Otherwise the real mailbox, over TLS (see [Connecting email](#connecting-email)), the tokens of Slack, and the origins and secrets of the applications that embed the widget |
| `LOCAL_MAIL_*`, `TEST_*`, `POSTGRES_PORT`                                       | Removed: they serve the local mail server, the tests and the local database only                                                                                                                                                     |

`SERVER_HOST`, `AGENT_URL`, `WIDGET_HOST`, `WEB_HOST`, the ports and `ATTACHMENTS_DIR` are set by the images and the Compose file, whatever `.env` says. Each service receives only the variables that `compose.production.yaml` names for it: the web interface gets no `SLACK_`, `EMAIL_` or model variable, the agent no secret of the channels, and only `migrate` and `tools` get `DATABASE_URL`, the owner of the database. A variable left empty counts as not set. The server does not start with a mistake in its settings, such as a channel set only in part, and its logs tell every mistake at once. The passwords of the database and of the agent given in `.env.example` are refused. Both trust settings are `true` because the reverse proxy replaces any `X-Forwarded-For` the person sends with their real address: Traefik does so by default.

### With Dokploy

[Dokploy](https://docs.dokploy.com/docs/core) deploys the Compose file from the repository, and its Traefik serves the domain names over HTTPS with Let's Encrypt certificates.

1. Create a Docker Compose service. Source: the Git repository `https://github.com/KissoHQ/agent-kira.git`, branch `main`. Compose Path: `./compose.production.yaml`.
2. Enter the variables of [Settings](#settings) in the environment of the service. Dokploy writes them to `.env`, next to `compose.production.yaml`, where the services read them: the deployment fails without it.
3. Add two domains, once their DNS records point to the server:
   - service `web`, container port `4112`, host `kira.example.com`, HTTPS on, certificate `letsencrypt`;
   - service `server`, container port `4113`, host `widget.example.com`, HTTPS on, certificate `letsencrypt`.
4. Deploy. Dokploy runs `docker compose -p <app name> -f compose.production.yaml up -d --build`: the migrations run first. Every later deployment, including one for a domain change, does the same: see [Updating](#updating) before the deployment of a new version.

The daily purge needs no job in the **Schedules** tab: the service `purge` runs it. Delete the job of an earlier version, which ran it in `web`: this service no longer has the right to delete.

Traefik sends no one to a container whose health check fails. The health check of the server therefore reads `/health`, which says the process answers: the widget keeps receiving messages while Ollama is down, and the team answers them. `/ready` tells what is missing (see [Checking](#checking)).

Leave the **Requests** page of Dokploy turned off: once activated, it writes the address of every page opened to a file, including those that start with `/link/`, which open the accounts until they are used.

The commands below run in a terminal on the server, in the folder where Dokploy fetched the code, `/etc/dokploy/compose/<app name>/code`, with `-p <app name>` added after `docker compose`. `<app name>` is the name Dokploy shows for the service.

### On another server

1. Get the code on the server and create `.env` from `.env.example`, with the variables of [Settings](#settings).
2. Build and start everything. `compose.host-proxy.yaml` publishes the two services on this machine only, for a reverse proxy installed on the server itself. The `migrate` service applies the migrations and sets the passwords of the roles; the server, the agent and the web interface start once it succeeded:

   ```bash
   docker compose -f compose.production.yaml -f compose.host-proxy.yaml up -d --build
   ```

3. Put a reverse proxy with HTTPS, such as Caddy or Nginx, in front of the two services:
   - the web interface, such as `https://kira.example.com`, to `127.0.0.1:4112`;
   - the widget, such as `https://widget.example.com/widget/`, to `127.0.0.1:4113`, with a body limit of 16 MB.

   It must replace the `X-Forwarded-For` the person sends with their address, or add it last. If it logs the addresses of the pages, as Nginx does by default, exclude those that start with `/link/`: they open the accounts until they are used (`location /link/ { access_log off; … }` with Nginx).

To update, see [Updating](#updating).

### First administrator

The steps from an empty installation to the three channels plugged in, for someone who does not know KIRA, are in [`docs/mise-en-service.md`](docs/mise-en-service.md), in French.

It is created in the browser, with a link sent by email:

1. Choose the mailbox that sends the links. On Gmail, turn on [2-Step Verification](https://myaccount.google.com/signinoptions/twosv), then create an [app password](https://myaccount.google.com/apppasswords): changing the password of the Google account revokes it. The agent does not read this mailbox.
2. Set these variables, then deploy:

   ```dotenv
   WEB_ADMIN_EMAIL=dana.support@team.example
   WEB_SMTP_HOST=smtp.gmail.com
   WEB_SMTP_USER=the-sending-address@gmail.com
   WEB_SMTP_PASSWORD=the-app-password-without-spaces
   ```

   The email of the administrator, like the one of every member, must never lead to the mailbox the agent reads: choose neither the address the clients write to nor one forwarded to it.

   `WEB_PUBLIC_ORIGIN` must be set too, and start with `https://`. With only a part of the `WEB_SMTP_` settings, the web interface does not start, and its logs name what is missing.

3. Open the interface, choose "Créer le compte administrateur" and give the address of `WEB_ADMIN_EMAIL`. The link received lets the person choose their password. It is valid for one hour and works once.

Nobody else can create this account: another address gets the same answer and no email. The page is closed once there is an administrator, who invites the others under Administration → Équipe.

Without a mailbox, or to help the only administrator when their own mailbox is lost, the command asks for the password twice:

```bash
docker compose -f compose.production.yaml run --rm -it tools node packages/core/scripts/add-staff.ts --email dana.support@team.example --name "Dana Support" --role admin
```

### Channels

Under Administration → Canaux, an administrator plugs in Slack, the mailbox and the widget, and changes the mailbox that sends the links to the team, without access to the server. The page tells the state of each one: plugged in, being connected, or what is wrong and what to do.

- Each page says where to find the keys, step by step. KIRA tries them before it saves them: one that is refused never replaces the one in use.
- The keys are encrypted with `SETTINGS_SECRET`, and never shown again. Without this setting, the pages say that it is missing, and the variables of `.env` keep working.
- An administrator who opens another page is told when a channel stopped working.
- What is saved there replaces the variables of `.env` for Slack and the mailbox, even once unplugged. For the widget, the sites of both are allowed.
- For new keys of Slack or of the mailbox, the server ends the messages in progress, stops, and Docker starts it again with them, in less than a minute. No message is lost, as for an [update](#updating). A site of the widget is added while it runs; only the first one, and the removal of the last one, make the server start again. A server started by hand (`pnpm start`) stops, and has to be started again.
- Once a channel is unplugged, the messages without an answer go to the review queue, and nobody is answered. Plugged in again, or for another mailbox or Slack workspace, KIRA starts afresh: what people wrote on Slack meanwhile, and the emails already read, are left to the team. New keys for the same channel change nothing to where KIRA stands.
- The key of the widget is cancelled when the last site of its project is removed.
- A mailbox with unread emails is refused until the administrator marks them as read, or ticks the box that lets KIRA answer them.

Keep `SETTINGS_SECRET` with the other settings, apart from the copies of the database: neither gives the keys without the other. With another value, or without it, the saved keys cannot be read: the page says so, and they have to be given again.

### Checking

`/ready` checks the database, and for the server the chat model, the agent and the start of each channel, and answers 503 with what is missing. Its checks run at most once every 5 seconds:

```bash
docker compose -f compose.production.yaml ps
docker compose -f compose.production.yaml exec server node -e "fetch('http://127.0.0.1:4111/ready').then((r) => r.text()).then(console.log)"
docker compose -f compose.production.yaml exec web node -e "fetch('http://127.0.0.1:4112/ready').then((r) => r.text()).then(console.log)"
```

`ps` shows a service `healthy` once its process answers; the agent is `healthy` once it reaches the database. The logs are read with `docker compose -f compose.production.yaml logs -f server agent web`; `LOG_LEVEL` sets the level of the server. eve sends no usage statistics: the image of the agent sets `EVE_TELEMETRY_DISABLED`.

### Updating

An update stops the server first, then the agent. A message in progress has 25 seconds to end; a longer one, such as with a model on a CPU, is cut, and handled from its start once the server is back. The emails received meanwhile wait in the mailbox. So do the messages sent on Slack, which KIRA reads once it is back ([Connecting Slack](#connecting-slack)). The widget and the web interface do not answer for a minute or so: choose a quiet moment.

1. [Copy the database](#maintenance), and wait for the end of the copy: the migrations cannot run during one. They wait for it for about 10 minutes, then give up.
2. Add `PURGE_DATABASE_URL` to the settings if it is missing, like `SERVER_DATABASE_URL` but with the `request_agent_purge` user and a new password: the update creates this role and sets its password. Without it, `docker compose` refuses to start.
3. Check the settings: KIRA refuses to start with these, which earlier versions accepted.
   - A password of `.env.example` in `APP_DATABASE_URL`, `SERVER_DATABASE_URL` or `AGENT_PASSWORD`: write another one, the update applies it.
   - The one of `.env.example` in `DATABASE_URL`: set another one in the database first, then write it in `POSTGRES_PASSWORD` and in `DATABASE_URL`:

     ```bash
     docker compose -f compose.production.yaml exec postgres psql -U request_agent -d request_agent -c '\password'
     ```

   - `EMAIL_` settings without `EMAIL_IMAP_HOST`, which used to turn email off: remove them all.
   - `WIDGET_IDENTITY_SECRETS` without `WIDGET_ALLOWED_ORIGINS`: remove it, or set both.

   Emails now leave through port 587 with STARTTLS, and no longer through 465:

   - a mailbox given in the web interface uses 587 at once. For a provider other than Gmail, check that its server accepts it;
   - without `WEB_SMTP_PORT`, the links of the accounts use 587: set it to 465 for a server that only accepts that one;
   - `EMAIL_SMTP_PORT` keeps its value: write 587 when the hosting company blocks 465. Any port other than 465 must accept STARTTLS.

4. With Dokploy, press Deploy. On another server, get the new version, then:

   ```bash
   docker compose -f compose.production.yaml build &&
     docker compose -f compose.production.yaml stop server agent web purge &&
     docker compose -f compose.production.yaml run --rm migrate &&
     docker compose -f compose.production.yaml -f compose.host-proxy.yaml up -d
   ```

When `migrate` fails, the database is as it was before: it checks the settings first, then applies the migrations all together or not at all. The other services stay stopped, so no one writes to a schema they do not know. `docker compose -f compose.production.yaml logs migrate` tells why with Dokploy, and the command itself on another server: a copy still running, a wrong password, or a setting that is missing. Correct it, then deploy again. When it is the server that does not start, `docker compose -f compose.production.yaml logs server` names every setting to correct. To have the previous version back meanwhile, deploy its commit with Dokploy, or run `docker compose -f compose.production.yaml start server agent web purge` on another server.

Once the migrations are applied, the previous version does not know what they changed: to go back to it, [restore the copy](#restoring-a-backup).

### Maintenance

The service `purge` deletes the data past its retention period (see [Personal data](#personal-data)), when it starts then every day; `docker compose -f compose.production.yaml logs purge` tells what it deleted, and `ps` shows it `unhealthy` after two days without a success. A file that cannot be deleted makes it fail: it tries again an hour later, until the file is gone. A file that the database does not know is kept as long as the others, then deleted. The logs of each service are kept up to 50 MB, the oldest lost first.

The settings (`.env`, or the environment in Dokploy) are not in the copies below: keep one of them too, in a place for secrets.

The backups are yours to schedule, such as every day from cron, and to keep on another machine: they hold personal data, so only the people in charge may read them. One copies the database, the other the files of the widget. The volume of the files is `<project>_attachments`: `kira_attachments` on another server, `<app name>_attachments` with Dokploy. The copy of the database takes its name once it is complete, so one that fails does not replace the last good one:

```bash
docker compose -f compose.production.yaml exec -T postgres pg_dump -U request_agent request_agent > kira.sql.new && mv kira.sql.new kira.sql
docker run --rm -v kira_attachments:/data:ro -v "$PWD":/backup node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c tar czf /backup/attachments.tgz -C /data .
```

The other commands run in the `tools` service, which `docker compose run` starts on demand. To erase a person on the server (see [Personal data](#personal-data)):

```bash
docker compose -f compose.production.yaml run --rm tools node packages/core/scripts/erase-contact.ts --email bruno.leroy@globex.example --confirm
```

#### Restoring a backup

On a new server, first run `docker compose -f compose.production.yaml run --build --rm migrate`: it starts the database only, and creates its roles, which the copy does not hold. Do not start the rest of KIRA before the copy is in place: it would read the mailbox and answer from an empty database.

Stop the programs, set the current database aside, and put the copy in its place. The files of the widget received since the copy are saved first, in `attachments-replaced.tgz`: the database put back does not know them, and the purge deletes them after their retention period.

```bash
docker compose -f compose.production.yaml stop server agent web purge
docker run --rm -v kira_attachments:/data:ro -v "$PWD":/backup node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c tar czf /backup/attachments-replaced.tgz -C /data .
docker compose -f compose.production.yaml exec postgres psql -U request_agent -d postgres -c "ALTER DATABASE request_agent RENAME TO request_agent_replaced"
docker compose -f compose.production.yaml exec postgres createdb -U request_agent request_agent
docker compose -f compose.production.yaml exec -T postgres psql -U request_agent -d request_agent -v ON_ERROR_STOP=1 --single-transaction < kira.sql
docker run --rm -v kira_attachments:/data -v "$PWD":/backup:ro node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c tar xzf /backup/attachments.tgz -C /data
```

Get the version of the code to run, the one of the copy or a later one, and start it with the `up` command. Then:

- expect the answers that waited to be sent at the time of the copy to go out, and the messages not handled yet then to be handled, again if they had been since;
- expect the emails and the messages of Slack received since the copy to be read and answered again, up to 30 days for Slack. Those of the widget are only in the database set aside;
- then erase again the people erased since the copy, which still holds their data: once the messages of Slack and the emails are read again, since those of these people come back too. Run the command [without `--confirm`](#erasing-a-person) at the end: it must find nothing left;
- once all is checked, delete `attachments-replaced.tgz` and the database set aside, which hold personal data: `docker compose -f compose.production.yaml exec postgres dropdb -U request_agent request_agent_replaced`.

### One container each

The server, the agent and the web interface each run as one container: the server and the web interface keep the order of the waiting messages and the limits of sign-in and of the widget in memory, and the agent keeps the session of each message in its own volume until the message is handled.

## Web interface

The team consults the requests and validates the decisions of the agent in a web interface, started separately from the server. It needs the database only.

1. Create the first administrator. Without the `WEB_SMTP_` settings, as on a local install, a command does it. It asks for the password twice, without showing it, and requires at least 15 characters. Running it again for the same email sets a new password and ends the open sessions:

   ```bash
   pnpm staff:add --email dana.support@team.example --name "Dana Support" --role admin
   ```

   The administrator then adds the others in the interface, under Administration → Équipe. With the `WEB_SMTP_` settings, they invite each person by email, who chooses their own password; without them, they create the account with a first password.

2. Start the interface:

   ```bash
   pnpm web
   ```

   It runs until it is stopped with Ctrl+C in its terminal. When port 4112 is already in use, often by another interface still running, it says so and stops: stop the other one, or choose another port with `WEB_PORT` in `.env`.

3. Open `http://127.0.0.1:4112` in Chrome or Firefox and sign in. Safari refuses the session cookie over plain HTTP, even on this machine.

The interface lists the requests with a search and filters, shows the review queue with the reasons of each review, and shows each request with its messages, the answers of the agent and its full history, the latest 50 messages first. A request can be validated with corrections, changed to another status, or confirmed or not as a duplicate, and a message filed in the wrong request can be moved: the history records the person who did it. A problem reported by several people has one line in the list, with their number: each person keeps their own request, which follows the status of the first one, and is not told of the others. When the request changed while the page was open, such as a new message, the action is refused and the page shows the request as it is now.

Someone who forgot their password chooses "Mot de passe oublié ?" on the sign-in page, and receives a link to choose another one, valid for one hour. All their sessions then end, and an email tells them that the password changed. This needs the `WEB_SMTP_` settings (see [First administrator](#first-administrator)). When no email can leave, such as after the app password was revoked, the page says so, and a banner tells the administrators.

Two roles share the interface:

| Role          | Can                                                                                                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Member        | Handle the requests, and change their own password under "Mon compte"                                                                                                                                                                      |
| Administrator | Also manage, under "Administration": the clients, their projects, the contacts and their projects, the [channels](#channels) and the project each one is dedicated to, the accounts of the team, and the files attached through the widget |

When the service of the OpenAI kind that runs a model announces its end (`shutdown_date` in its list of models), a banner tells the administrators on every page, three days before, two days before and the day before. It says what stops working and which setting to change. When the end could not be read for more than two days, the banner says so instead. Some services never announce an end: nothing is then shown.

To change the model, set `OPENAI_MODEL` or `EMBEDDING_MODEL` in `.env`, then run `docker compose -f compose.production.yaml up -d`, or press Deploy in Dokploy. A `restart` is not enough: it keeps the old settings. With another embedding model, [import the help articles again](#knowledge-base): until then, the agent finds none of them.

Nothing is deleted: a client or a project that ends is archived, a contact or an account is disabled, so the history of the requests stays whole. Every change to an account of the team asks the own password of the administrator again, and every action of the administration is written to the logs with who did it. The key of a project never changes once created: the widget, the channels and the commands name it. A session ends after 8 hours, or after 1 hour without use. The choices and protections of the interface are described in [decision 008](docs/decisions/008-web-interface.md).

## Knowledge base

The agent answers questions on how to use a product from the help articles of the sender's projects. Load the fictitious articles of the demonstration projects, which needs Ollama:

```bash
pnpm kb:import --demo
```

To load your own articles, write one Markdown file per article, in a folder per project key, with the title as the first `# ` heading, such as `help/PORTAL/factures.md`. Then run `pnpm kb:import help`. Running it again updates the articles of the same files. Deleting a file does not remove its article: `pnpm kb:remove` lists the articles in place, and `pnpm kb:remove PORTAL/factures.md` removes one that is out of date, so the agent no longer answers from it. How the articles are searched, and why, is described in [decision 010](docs/decisions/010-knowledge-base.md).

On the server, the `tools` service imports the same folder, named by its full path:

```bash
docker compose -f compose.production.yaml run --rm -v /srv/kira/help:/help:ro tools node packages/core/scripts/import-knowledge.ts /help
```

## Web widget

Client applications embed the widget with one script tag: their users write to the agent from the application, attach files or a capture of their screen, and follow the answer and the status of their request. The application signs the identity of the person signed in, so the agent knows who writes. How to embed it and sign the identity is described in [`docs/widget.md`](docs/widget.md), and the choices in [decision 011](docs/decisions/011-web-widget.md).

To try it locally, set `WIDGET_ALLOWED_ORIGINS`, `WIDGET_IDENTITY_SECRETS` and `ATTACHMENTS_DIR` as [`docs/widget.md`](docs/widget.md) shows, start the agent and the server, then open the demo page of a fictitious customer portal:

```bash
pnpm demo:widget
```

## Connecting Slack

An administrator can plug Slack in from the web interface, which opens Slack with the app already filled in (see [Channels](#channels)). The steps below set it with `.env` instead.

The agent connects to Slack in Socket Mode: the server opens the connection, so no public address or tunnel is needed. Use a test workspace, never a company workspace with real data.

1. Create a free workspace at [slack.com/get-started](https://slack.com/get-started#/createnew).
2. At [api.slack.com/apps](https://api.slack.com/apps), select **Create New App**, then **From a manifest**, choose the workspace, and paste the content of [`packages/core/slack-app-manifest.yaml`](packages/core/slack-app-manifest.yaml).
3. In **Basic Information**, under **App-Level Tokens**, generate a token with the `connections:write` scope, and set it as `SLACK_APP_TOKEN` in `.env`.
4. In **Install App**, install the app to the workspace, and set the **Bot User OAuth Token** as `SLACK_BOT_TOKEN` in `.env`.
5. Start the server with `pnpm dev`. The log shows `Slack adapter listening`.
6. In Slack, invite the bot to a channel with `/invite @KIRA`, then mention it, or send it a direct message.

The agent handles mentions, in a channel or a group conversation it was added to, direct messages, messages with a file, and replies in the threads it already takes part in, from people who already wrote to it there: a colleague who answers in the thread without naming the agent is not handled. It ignores the other messages of a channel, without storing them. It adds 👀 to a message it handles, then answers in its thread, usually 2 to 7 minutes later on a CPU. Its answers are posted as plain text: they cannot notify a channel or hide a link.

A message sent while the server is off, such as during an update, is read once it is back, and answered then: at each connection, the server reads what was written since the last one, up to 30 days before, in the conversations the agent is in. They are answered from the oldest to the newest. The few that are not found, or wait for a person, are listed in [decision 005](docs/decisions/005-slack-connection.md#revision-messages-sent-while-the-server-is-off-december-2026). For this, the app needs the rights `channels:read`, `groups:read`, `im:read` and `mpim:read`, `users:read` to know whether someone who writes for the first time belongs to the workspace, and `metadata.message:read` to find its own answers again instead of posting them twice. An app created before them keeps working, but only finds these messages in the channels where the agent already received one, and gives those of people it does not know yet to a person as unverified; the log says so: in the settings of the app, under **App Manifest**, paste the file again, then choose **Install App** and **Reinstall**. The two tokens stay the same.

A Slack user only gets rights when Slack says they belong to the workspace of the app: a person of another organization, such as in a Slack Connect channel, is unverified. KIRA adds a member of the workspace to the contacts at their first request or question, by their Slack member ID, and they follow the requests they made. To also give them the requests of a project, an administrator opens their contact in the web interface and chooses the project. The channels dedicated to a project are set there too.

## Connecting email

The agent watches its mailbox over IMAP and answers over SMTP. With the values of `.env.example`, it uses the local mail server started by `pnpm db:up`, with no account to create: start the server with `pnpm dev`, and the log shows `Email adapter listening`.

Any mail client can write to the agent on the local mail server, at `127.0.0.1`, SMTP port `3025` and IMAP port `3143`, which `LOCAL_MAIL_SMTP_PORT` and `LOCAL_MAIL_IMAP_PORT` can change. It accepts mail for any address, and creates a mailbox for each recipient, whose login and password are its address. Only this machine can reach it: the tests keep using it.

### With Gmail

An administrator can give this mailbox in the web interface (see [Channels](#channels)). The steps below set it with `.env` instead.

For people to write to the agent from their own mailbox, the agent gets a Gmail account of its own. It handles and answers every email of its inbox, so it must never be a personal mailbox.

1. Create the Gmail account of the agent.
2. Turn on 2-Step Verification for that account, at <https://myaccount.google.com/signinoptions/twosv>.
3. Create an app password at <https://myaccount.google.com/apppasswords>. Google refuses the account password itself over IMAP and SMTP.
4. In `.env`, set the email variables as below, with the app password written without spaces:

   ```dotenv
   EMAIL_USER=the-agent-address@gmail.com
   EMAIL_PASSWORD=the-app-password
   EMAIL_ADDRESS=the-agent-address@gmail.com
   EMAIL_IMAP_HOST=imap.gmail.com
   EMAIL_IMAP_PORT=993
   EMAIL_SMTP_HOST=smtp.gmail.com
   EMAIL_SMTP_PORT=587
   EMAIL_SECURE=true
   EMAIL_TRUSTED_AUTHSERV_ID=mx.google.com
   ```

5. Register each person who writes to the agent, with their organization and projects, so their emails are recognized:

   ```bash
   pnpm contact:add --email emma.petit@example.com --name "Emma Petit" --organization Acme --project SHOP
   ```

At its first start, the agent reads the unread emails of the inbox: mark the welcome emails of Google as read before. After that, it also handles the emails that a person opened in Gmail before it read them. Changing the app password, or the account password, which revokes app passwords, requires updating `EMAIL_PASSWORD`. The choices are explained in [decision 006](docs/decisions/006-email-connection.md).

### What the agent does with an email

The agent handles each new email, keeps it with its attachments' descriptions, and answers in the same thread, with the request reference in the subject. A reply is attached to its conversation through its `In-Reply-To` and `References` headers, and the history quoted in a reply is not given to the model. An email that names a thread where nobody of its email domain wrote starts its own thread, so it never joins the conversation of another company. Automatic emails, such as out-of-office replies, mailing lists or bounces, are kept but neither handled nor answered, and the answers of the agent are marked `Auto-Submitted: auto-replied`, so robots do not answer each other.

A sender is verified by two proofs, and one is not enough:

1. The receiving mail server found that DMARC passed for the domain of the From address, as it writes in its `Authentication-Results` header: set `EMAIL_TRUSTED_AUTHSERV_ID` to the name of that server. A sender can write such a header in the email itself, so any other one is ignored, and one that can be understood in two ways is refused.
2. The company of the sender signed the email (DKIM). The agent checks the signature itself, with the public key the company publishes in its DNS: nobody else can sign for its domain. The signature must cover the whole text and the subject, be at most 7 days old when the email arrives, and the email must have only one reading: a line that is not a header field, two subjects, or an unsigned type that does not agree with the text is refused, since someone could change what a signed email says that way. When the signature covers the recipients, the email must be written to the agent or to an address of a project: declare in the channels of the project an address that forwards its emails to the agent. Some mail servers, such as Outlook.com, do not sign the recipients: an email that a client wrote to someone else could then be sent to the agent, within 7 days ([limits](docs/decisions/006-email-connection.md#verifying-the-sender)). While the key cannot be asked within 5 seconds, such as when DNS is down, the email is kept and checked again after 1 and 5 minutes, then goes to the team, as an email larger than 25 MB does at once. The log says why a sender is not verified.

The local mail server adds no such header: without `EMAIL_TRUST_LOCAL_SENDERS=true`, every sender is unverified there, and their requests wait for a review.

The From address of an unverified email can be forged, to make the agent write to someone else from the company's domain. So the answers depend on the sender:

| Sender                                              | Answer                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Verified, known by the company                      | The answer of the agent, at most 30 an hour to one address                                   |
| Verified, not known                                 | The answer of the agent, at most 20 a day to one address                                     |
| Unverified                                          | A fixed notice, "Nous avons bien reçu votre message…", with the reference, at most one a day |
| DMARC failed for its domain at the receiving server | Nothing: the request is filed for a review                                                   |

In a day, strangers get at most 100 notices, 20 of them for the addresses of one domain, and 150 answers for the verified ones: half of the 500 emails that a Gmail mailbox can send. The answers to the people the company knows are counted apart. A question whose answer is not sent, or replaced by the notice, is filed for the team.

`EMAIL_SECURE=false` is refused for a mail server on another machine: real servers are reached on their TLS ports, such as 993 for IMAP and 587 for SMTP. The connection that sends uses TLS from the start on port 465, and must switch to TLS before the password on any other port. Some hosting companies, such as Hetzner, block 465 by default.

An address dedicated to a project, such as one forwarded to the agent's mailbox, is declared in `project_channels`.

## Usage

The demonstration of both scenarios, with the expected results, is in [`docs/demo.md`](docs/demo.md). On the local mail server, a fictitious email can be sent to the agent, and its answer awaited, with:

```bash
pnpm demo:email
```

## Personal data

### What the models receive

With Ollama on your own machines, no text leaves them. With `MODEL_PROVIDER=openai` or `EMBEDDING_PROVIDER=openai`, the service named in the settings receives:

| Model      | What it receives                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Chat       | The text and subject of each message, the 4 messages before it in the conversation, the name, role, company and projects of a known sender, the titles of their 10 latest requests, the titles and summaries of the requests of other people compared with a new one to find duplicates, and the requests and help articles read to answer |
| Embeddings | The text of the messages that become requests, the texts of the requests, the questions asked and the help articles                                                                                                                                                                                                                        |

Files are never sent, nor is the address of the sender, unless a text holds it: a signature at the end of an email often does.

[OpenAI](https://developers.openai.com/api/docs/guides/your-data) does not train its models on this data, and may keep it up to 30 days to detect abuse, or longer when the law or the protection of its services requires it. KIRA asks it not to keep the messages in the logs of the project either (`store: false`). Two options depend on an agreement with OpenAI: no retention at all, and [processing in Europe](https://developers.openai.com/api/docs/guides/data-residency), with `OPENAI_BASE_URL` and `EMBEDDING_BASE_URL` set to `https://eu.api.openai.com/v1`. Before real messages go through it, tell the people who write to KIRA that this service reads them, and sign its data processing agreement (GDPR, articles 13 and 28).

### Erasing a person

A person who asks for their data to be erased (GDPR, article 17) is erased with one command, as the owner of the database. Without `--confirm`, it only shows what it would erase:

```bash
pnpm contact:erase --email bruno.leroy@globex.example
pnpm contact:erase --email bruno.leroy@globex.example --confirm
```

The emails that could not be read and say they come from this address are included, and counted apart since nothing proves it. It replaces what the person wrote and the answers they got with "[effacé à la demande de la personne]", empties the original payloads of their conversations, including the emails of others that may quote them, removes the texts of their requests and the texts kept in their history, deletes their files from `ATTACHMENTS_DIR`, and replaces their name, email and Slack ID. A message of the person still waiting for the agent is closed: the agent neither files nor answers it. A file that cannot be deleted is named with the reason, the command ends with an error, and the purge tries it again each time it runs, until it is gone. Nothing is deleted from the history: the requests keep their type, status, project and dates. The command does not reach what a model service still keeps (see above), nor the emails in the mailbox, nor the messages in Slack: delete them there too, or KIRA could read them again after a [restored backup](#restoring-a-backup). `--slack U012AB3CD` names a Slack person. An account of the team is disabled in the web interface instead.

`pnpm db:purge` deletes the sessions of the web interface that ended more than 30 days ago and the links sent by email that ended more than a day ago, and empties the original payload of the messages handled, and of the answers sent, more than 365 days ago (`--source-retention-days` changes it). Their text stays. It also deletes the files attached through the widget 7 days after their request is resolved or closed (`ATTACHMENT_RETENTION_DAYS` changes it, for the purge and for what the interface tells), once nothing is left to review in it, or after they were received when their message belongs to no request, and the files of the folder that no message refers to any more. The name, type and size of a deleted file stay with its message. On the server, the service `purge` runs it every day; elsewhere, run it once a day, such as from cron.

The files of an open request are kept as long as it is open. They take space under the quota of the widget (`WIDGET_ATTACHMENTS_QUOTA_MB`, 2 GB by default): beyond, new files are refused. An administrator frees space at once under Administration → Fichiers, which lists the stored files with their size, and deletes any of them.

## Tests and code quality

| Command                    | What it checks                                                                                                                                                                                                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`                | Tests (Vitest) of every package, one package after the other, including the two demonstration scenarios from the channel to the stored request. The model is simulated, Ollama is not needed. The tests need the database and the local mail server (`pnpm db:up`) and use the separate test database, created automatically |
| `pnpm typecheck`           | TypeScript types, in strict mode                                                                                                                                                                                                                                                                                             |
| `pnpm lint`                | Lint rules with oxlint, including type-aware rules                                                                                                                                                                                                                                                                           |
| `pnpm format:check`        | Formatting with Prettier. `pnpm format` fixes it                                                                                                                                                                                                                                                                             |
| `pnpm eval:classification` | Quality of the classifier on labeled messages, with the model set by `MODEL_PROVIDER`. Takes more than an hour on a CPU with Ollama; about 2 minutes, and paid, with OpenAI. Not part of `pnpm test`                                                                                                                         |
| `pnpm eval:duplicates`     | Quality of the duplicate check on labeled messages and their candidates, with the model set by `MODEL_PROVIDER`. Takes about 15 minutes on a CPU with Ollama; paid with OpenAI                                                                                                                                               |
| `pnpm eval:agent`          | Calls, tokens and time of the agent on fictitious messages, with the real model, its answers, and the limits computed from them ([`docs/agent.md`](docs/agent.md#limits-of-a-run)). Takes about 50 minutes on a CPU with Ollama; about 2 minutes, and paid, with OpenAI                                                      |

## Project structure

```
agent-kira/
├── apps/
│   ├── web/                        Web interface of the team
│   │   └── src/
│   │       ├── main.ts             Starts the interface
│   │       ├── config.ts           Environment variables validation
│   │       ├── listen.ts           Starts listening, and tells a busy port in plain words
│   │       ├── app.ts              Pages, actions, sign-in and protections
│   │       ├── admin.ts            Administration pages and the page of one's own account
│   │       ├── admin-forms.ts      Forms of these pages, and what they tell after an action
│   │       ├── channels.ts         Pages that plug in Slack, the mailboxes and the widget
│   │       ├── channel-status.ts   What these pages tell about a channel
│   │       ├── account-checks.ts   Tries the keys of a channel before they are saved
│   │       ├── account-mail.ts     Mailbox that sends the links, of the pages or of the installation
│   │       ├── account-links.ts    First administrator, forgotten password and the links sent by email
│   │       ├── account-emails.ts   Texts of the emails about the accounts
│   │       ├── mailer.ts           Sends these emails, over TLS
│   │       ├── sign-in-limiter.ts  Refuses sign-in for a while after repeated failures
│   │       ├── password-checks.ts  Bounds the password checks running and waiting at once
│   │       └── views/              Pages, rendered on the server, and their labels in French
│   ├── agent/                      Agent built with eve, in its own process
│   │   ├── agent/
│   │   │   ├── agent.ts            Model, context window, no tool of eve, deletion of the sessions
│   │   │   ├── instructions.md     Instructions of the agent
│   │   │   ├── instructions/       Information computed by the server for each message
│   │   │   ├── tools/requests.ts   The thirteen tools, built for the sender of each message
│   │   │   ├── hooks/step-limit.ts Stops the model at the step limit of the message
│   │   │   ├── channels/kira.ts    The only route: the server sends each message, with the password
│   │   │   └── lib/                Settings, turn of the session, tools and what they did
│   │   └── test/                   The agent of the tests, with a scripted model, and its setup
│   └── server/                     Server: channels, classification, answer check, delivery
│       ├── scripts/demo-email.ts   Sends a demonstration email and waits for the answer
│       ├── scripts/demo-widget.ts  Demo page of a customer portal that embeds the widget
│       ├── eval/                   Fictitious messages to measure the agent with the real model
│       └── src/
│           ├── main.ts             Starts the server: logs, /health, /ready and the channels
│           ├── config.ts           Environment variables validation
│           ├── channel.ts          What each channel gets from the server when it starts
│           ├── channels.ts         Starts the channels, and follows the settings of the web interface
│           ├── channel-plans.ts    Settings of each channel: the web interface or the environment
│           ├── channel-states.ts   Tells the web interface the state of each channel
│           ├── shutdown.ts         Ends the work in progress when the server is told to stop
│           ├── logger.ts           One line per event on the standard output
│           ├── channel-handler.ts  Database and agent shared by the channel adapters
│           ├── inbox.ts            Waiting messages of a channel, taken up again after a restart
│           ├── agent-turns.ts      Messages given at once to a model on this machine
│           ├── lasting-failure.ts  Tells when trying again is useless
│           ├── agent-quota.ts      How many messages of each sender go to the model
│           ├── fair-queue.ts       Lanes that move at the same time, and turns between senders
│           ├── reliable-handling.ts  Retries, and filing for a person after the last failure
│           ├── retry.ts            Waits before reaching again a service that is down
│           ├── readiness.ts        /health and /ready: database, model, agent and channels
│           ├── model-ends.ts       Asks each day when the service will stop a model in use
│           ├── scenarios.test.ts   Email → Agent → Request and Slack → Agent → Request, end to end
│           ├── email/
│           │   ├── parse.ts        Reads an email in a process of its own, with a time limit
│           │   ├── parse-process.ts  That process: sender, thread, new text, attachments
│           │   ├── address.ts      The usual form of an address, so a disguised domain is recognized
│           │   ├── process.ts      Starts such a process, without the secrets of the server
│           │   ├── unreadable.ts   What the team sees of an email that cannot be read
│           │   ├── reply-quota.ts  How many answers each address gets
│           │   ├── policy.ts       Verified senders and automatic emails
│           │   ├── signature.ts    Checks the signature of the company of the sender (DKIM)
│           │   ├── signature-process.ts  The process that checks it
│           │   ├── header-block.ts  Refuses headers that two libraries could read differently
│           │   ├── unsigned-blanks.ts  Removes the blanks that a signature does not cover
│           │   ├── unsigned-type.ts  Compares an unsigned type with the text it describes
│           │   ├── adapter.ts      Stores, queues and answers emails
│           │   ├── connect.ts      IMAP and SMTP clients
│           │   └── start.ts        Starts email with the server when it is configured
│           ├── widget/
│           │   ├── script.ts       The script embedded by the applications
│           │   ├── adapter.ts      Stores, queues and answers widget messages, and serves conversations
│           │   ├── identity.ts     Identity of the person, signed by the application
│           │   ├── files.ts        Attached files: count, size and type read from the content
│           │   ├── admission.ts    Limits of the public widget: rate, waiting messages, uploads
│           │   ├── body.ts         Receives a message within a size and a time
│           │   └── start.ts        Starts the widget on its own port when it is configured
│           ├── slack/
│           │   ├── events.ts       Which Slack events reach the agent
│           │   ├── adapter.ts      Stores, queues and answers Slack messages
│           │   ├── catch-up.ts     Reads the messages sent while the server was off
│           │   ├── connect.ts      Socket Mode and Web API clients
│           │   └── start.ts        Starts Slack with the server when it is configured
│           └── agent/
│               ├── client.ts       Calls the agent on its route, with its password
│               ├── handle-message.ts  Classifies a message, has the agent handle it, files what it left
│               ├── answer-check.ts    Checks the answer of the agent before it is sent
│               ├── links.ts        Links, addresses and phone numbers of an answer, and who gave them
│               └── reply.ts        Answer written by code when no answer passes
├── packages/
│   └── core/                       Business core, independent of any channel
│       ├── drizzle/                SQL migrations, generated from the schema
│       ├── slack-app-manifest.yaml Settings of the Slack app
│       ├── eval/                   Labeled messages to measure the classifier
│       ├── scripts/                Migration, demo data, team accounts, contacts, knowledge base, erasure, purge and evaluation commands
│       ├── src/
│       │   ├── env.ts              Environment variables validation
│       │   ├── untrusted.ts        Wraps text written by senders before a model reads it
│       │   ├── agent/
│       │   │   ├── protocol.ts     What the server and the agent send each other, and the limits
│       │   │   ├── tool-outcome.ts What each tool of the agent did
│       │   │   └── explain.ts      Codes of the database in plain words, for the model
│       │   ├── messages/
│       │   │   ├── inbox.ts        Stores channel messages once, with their conversation
│       │   │   ├── conversation.ts What a conversation said, where it started, who wrote in it
│       │   │   ├── storable.ts     Replaces the characters PostgreSQL refuses
│       │   │   ├── handling.ts     Which messages are handled, and the attempts
│       │   │   ├── mailbox-cursor.ts  How far the agent has read its mailbox
│       │   │   └── slack-cursor.ts    Until when the messages of Slack were received
│       │   ├── contacts/
│       │   │   ├── save-contact.ts Registers a person who writes to the agent
│       │   │   └── membership.ts   Whether a person works on a project
│       │   ├── admin/
│       │   │   ├── catalog.ts      Organizations, projects and their channels
│       │   │   ├── model-ends.ts   When the service stops a model, and who is told
│       │   │   └── people.ts       Contacts and the projects they work on
│       │   ├── privacy/
│       │   │   └── erase.ts        Erasure of a person, and purge of old data
│       │   ├── limits/
│       │   │   ├── rate-limiter.ts Requests per key in windows of time
│       │   │   ├── address-key.ts  The key of a network address: a whole network in IPv6
│       │   │   ├── cached-check.ts Runs a check at most once in a while
│       │   │   └── http-server.ts  Open connections: kept behind a proxy, closed when the server stops
│       │   ├── knowledge/
│       │   │   ├── embedder.ts     Vectors of articles, questions and requests
│       │   │   ├── articles.ts     Saves articles and finds those closest to a question
│       │   │   └── demo-articles.ts  Fictitious help articles of the demonstration projects
│       │   ├── classification/
│       │   │   ├── taxonomy.ts     Definitions of the request types and priorities
│       │   │   ├── classifier.ts   Classification call to the model, with its confidence
│       │   │   ├── duplicate-judge.ts  Asks the model which request repeats a message
│       │   │   ├── model.ts        Sends the call to Ollama or to the OpenAI API
│       │   │   ├── ollama.ts       Structured call to Ollama and token probabilities
│       │   │   ├── patient-fetch.ts  Waits for Ollama as long as the time limit set
│       │   │   └── openai.ts       Structured call to the OpenAI API and token probabilities
│       │   ├── staff/
│       │   │   ├── password.ts     Argon2id password hashes
│       │   │   ├── accounts.ts     Accounts of the team and sign-in
│       │   │   ├── links.ts        Links sent by email to choose the password of an account
│       │   │   └── sessions.ts     Sessions of the web interface
│       │   ├── settings/
│       │   │   ├── seal.ts         Encrypts the keys given in the web interface
│       │   │   ├── channels.ts     Accounts of Slack and of the mailbox of the clients
│       │   │   ├── account-mailbox.ts  Mailbox that sends the links to the team
│       │   │   ├── widget.ts       Sites of the widget, and the keys of their projects
│       │   │   ├── states.ts       State of each channel, told by the server
│       │   │   ├── refusals.ts     Tells a refused key from a service that does not answer
│       │   │   └── slack-app.ts    Link to the creation of the Slack app
│       │   ├── db/
│       │   │   ├── schema.ts       Data model
│       │   │   ├── client.ts       Database connection
│       │   │   ├── errors.ts       PostgreSQL error codes the code expects
│       │   │   ├── migrate.ts      Migration runner
│       │   │   ├── app-role.ts     Passwords of the three restricted roles
│       │   │   └── seed.ts         Fictitious demo data
│       │   └── requests/
│       │       ├── turn.ts         Sender and project of the message, computed before the model
│       │       ├── classified-turn.ts  Classification of the message and human review rules
│       │       ├── access.ts       The access rule applied to every operation
│       │       ├── reference.ts    References such as REQ-0042
│       │       ├── views.ts        What the operations return, and their results
│       │       ├── inputs.ts       Validated inputs of the operations
│       │       ├── commands.ts     Create, clarify, update, add a message
│       │       ├── duplicates.ts   Candidates for a duplicate, and the check by the model
│       │       ├── request-embeddings.ts  Vectors of the requests, to compare their meaning
│       │       ├── status.ts       Status changes, followed by the confirmed duplicates
│       │       ├── review.ts       Review queue: list, review, duplicates, messages moved
│       │       ├── review-reasons.ts  Why a request waits for a person, and what its sender sees
│       │       ├── console.ts      What the web interface reads, and status changes
│       │       └── queries.ts      Find, status, list, search, identify
│       └── test/                   Test database setup and fixtures, shared with the apps
├── docs/
│   ├── architecture.md             Parts, path of a message, adding a channel
│   ├── demo.md                     Step-by-step demonstration of the three scenarios
│   ├── widget.md                   Embedding the widget in an application
│   ├── mise-en-service.md          Putting an empty installation in service, step by step, in French
│   ├── agent.md                    How a message is handled, types, review, measured quality
│   ├── data-model.md               Tables and their columns
│   └── decisions/                  Technical choices and their reasons
├── .github/
│   ├── workflows/ci.yml            Checks of every pull request, up to the start of the whole deployment
│   ├── dependabot.yml              Weekly updates of dependencies, actions and images
│   └── pull_request_template.md
├── .env.example                    Configuration template
├── compose.yaml                    Local PostgreSQL database and mail server
├── compose.production.yaml         KIRA on one server: database, migrations, server, agent, web interface
├── compose.host-proxy.yaml         Publishes the two services on the server, for a proxy installed on it
├── Dockerfile                      Images of the server, the agent and the web interface
├── .nvmrc                          Node.js version
├── .oxlintrc.json                  Lint rules
├── package.json                    Root scripts
├── pnpm-workspace.yaml             Workspace packages and shared dependency versions
└── tsconfig.base.json              TypeScript settings shared by all packages
```

All dependency versions are declared once in the `catalog` of `pnpm-workspace.yaml`, and packages reference them with `catalog:`.

## Known limitations

- On each channel, the people the company knows and the others are handled apart, one message at a time each, and each sender has their turn. A message left unhandled by a restart is handled again at the next start.
- On each channel, the agent handles at most 100 messages an hour from one person the company knows. From the others, it handles at most 20 a day from one sender, 100 from one company domain, or from one network address in the widget, and 500 in total; verified senders and those who are not are counted apart. Beyond, nothing is refused: the message is filed for a person without the model, with the reason `TOO_MANY_MESSAGES`. The messages of one sender in a day are gathered in one request, until a person reviews it, and these requests come last in the review queue. In the review queue, one button closes those of the senders whose address is proved and who wrote too much, and another all the others, among whom may be real clients. These counts are kept in memory: a restart clears them ([decision 007](docs/decisions/007-duplicates-and-reliability.md#messages-given-to-the-model)).
- The agent works at most 2000 seconds (about 33 minutes) on one message, its rewrite included. Beyond, the message is filed for a person, who gets its reference.
- An answer is kept with its message until the channel takes it. When Slack or the mail server refuses it, it is sent again after 1, 5 and 15 minutes, then every 15 minutes, and again after a restart. On Slack, the server first looks whether the answer is already in the thread, so a call without an answer does not post it twice. It is given up a day after its message was handled, counted from the database so a restart does not start again, or at once when the refusal is final: a Slack channel deleted or archived, the bot removed from it, an address or a message the mail server refuses for good. The log says so, and the request stays in the web interface. A Slack call waits at most 30 seconds.
- A mailbox of Microsoft 365 or Outlook cannot be plugged in: Microsoft no longer accepts a password for the programs that read a mailbox, and KIRA does not support the sign-in it asks for instead (OAuth). With another provider than Google, no sender is verified: every request waits for the team.
- The first time KIRA reads a mailbox, it takes the emails that are unread. If this first reading is cut, such as by the database, an email that a person opens before the next one is left to them.
- The page of the channels tells that Slack or the mail server refuses a key, not that the server that sends the emails is down: only the logs tell it.
- When Slack or the mail server is unreachable at startup, the server tries again after 10 seconds, then waits longer each time, up to every 5 minutes.
- Some duplicates are missed: on 10 messages written on purpose without the words of the request they repeat, the search found 6. A person can mark them.
- The files of the widget are kept as long as their request is open: when many requests stay open, an administrator frees the space.
- Email attachments are described (name, type, size) in the interface but cannot be downloaded: their content is only kept inside the stored source of the email. Files sent through the widget are stored: the team opens the images and downloads the others.
- A sender whose company does not sign its emails with its own domain is never verified: their requests are filed, and wait for a review of the team. A stolen mailbox is not detected: the emails sent from it are signed by the real company.
- An email larger than 25 MB is read and stored up to that size: its text is handled, but the files at its end are missing or incomplete, as the interface tells. The original stays in the mailbox. The signature of its sender is checked at reception on the whole email, which is read again from the mailbox for that; when this fails or takes more than 60 seconds, the sender is not verified. Emails are read one at a time, apart from the rest of the server, which keeps answering. One that takes more than 20 seconds or 128 MB of memory to read, has more than 50 parts inside each other, or names no sender that can be used, is given up: the team finds it in the review queue, with what tells how to open it in the mailbox. Its sender gets no answer. Forwarded emails inside each other are read up to 3 levels: the next one is listed as a file. When only its quoted history cannot be found within 2 seconds, it is handled with its whole text.
- The text of a message is kept up to 10,000 characters and its subject up to 500, so the model and the search always read a bounded text. A longer text ends with " […]" in the interface. The original message stays whole in the stored source, up to 25 MB for an email.
- The widget must be reachable from the browsers of the applications. It listens on this machine only by default: a reverse proxy serves `WIDGET_PORT` over HTTPS.
- A support question answered from a help article gets no request: if the model wrongly judges that an article answers it, the team does not see it. The articles themselves are written and kept up to date by the team.
- Answers are written by a model. The check blocks codes, promises, unknown requests, unknown links and false claims of forwarding, but a clumsy sentence can still pass. The system records no assignee and no planned date: questions about them are passed to the team.
- The agent is reached with one password, `AGENT_PASSWORD`, shared by the server and the agent only, on the internal network. The web interface of the team has its own accounts.
- Sign-in to the web interface allows 5 attempts per email and 30 per network address within 15 minutes, then refuses them for 15 minutes. The last account used in a browser, less than 30 days ago, has 5 attempts of its own there, so a stranger who fails on purpose does not lock its owner out; from another browser, or after a new password, the owner waits like everyone else ([decision 008](docs/decisions/008-web-interface.md#who-may-sign-in)). Two password checks run at a time and 50 more can wait; beyond, the interface asks to retry in a few seconds. These counts are kept in memory: a restart clears them.
- The links of the accounts are limited: 3 open ones for an email, 8 requests an hour from a network address, and 200 for forgotten passwords in a day for the whole team, so the invitations keep a share of the 500 emails a Gmail mailbox sends in a day. Beyond, an administrator gives the new passwords.
- Whoever reads the mailbox of a member of the team can choose a new password for their account: protect these mailboxes with two-step verification. The interface itself asks for the password only.
- eve is a young project: version 1.0 came out on 15 November 2026. Its sessions are kept on the disk of the agent while a message is handled: after an upgrade of eve, a message in progress is handled again from the start ([decision 012](docs/decisions/012-eve-agent.md)).
- The local model takes about 6 GB of memory: on a machine with 16 GB, other heavy programs such as web browsers can make Linux stop it for lack of memory.
- The local model is slow on a CPU: classifying a message takes from 20 s to 60 s, and the agent adds its own calls. Its classification is measured on 80 fictitious messages only, described in [`docs/agent.md`](docs/agent.md).
