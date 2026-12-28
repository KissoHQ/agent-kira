# Architecture

The system receives messages from Slack, from a mailbox and from a web widget, turns them into structured requests with an agent built with [eve](https://github.com/vercel/eve), and lets the team consult and validate them in a web interface. This page describes its parts, the path of a message, and how to add a channel. The reasons behind each choice are in [`decisions/`](decisions/).

## Parts

```mermaid
flowchart LR
    subgraph External
        Slack["Slack<br/>Socket Mode"]
        Mail["Mail server<br/>IMAP and SMTP"]
        Accounts["Mailbox of the accounts<br/>SMTP"]
        Apps["Client applications<br/>widget script"]
        Ollama["Ollama<br/>ornith:9b, qwen3-embedding:0.6b<br/>or an API of the OpenAI kind for the chat and the embedding models"]
    end
    subgraph server["apps/server: server"]
        Channels["Start and state<br/>of the channels"]
        SlackAdapter["Slack adapter"]
        EmailAdapter["Email adapter"]
        WidgetAdapter["Widget adapter<br/>/widget routes"]
        Reliable["Reliable handling<br/>retries, recovery"]
        Handler["Message handler<br/>answer check"]
    end
    subgraph agentApp["apps/agent: agent built with eve"]
        Route["Internal route<br/>password of the agent"]
        Agent["Request agent<br/>tools built per message"]
    end
    subgraph web["apps/web: web interface"]
        Pages["Pages and actions<br/>behind sign-in"]
    end
    subgraph core["packages/core: business core"]
        Turn["Sender and project<br/>fixed rules"]
        Classifier["Classifier and<br/>duplicate judge"]
        Requests["Request operations<br/>access rule"]
        Knowledge["Knowledge base<br/>help articles"]
        Staff["Team accounts<br/>and sessions"]
        Settings["Settings of the channels<br/>encrypted keys"]
    end
    DB[("PostgreSQL")]

    Slack <--> SlackAdapter
    Mail <--> EmailAdapter
    Apps <--> WidgetAdapter
    SlackAdapter --> Reliable
    EmailAdapter --> Reliable
    WidgetAdapter --> Reliable
    Reliable --> Handler
    Handler --> Turn
    Handler --> Classifier
    Handler --> Route
    Route --> Agent
    Classifier --> Ollama
    Agent --> Ollama
    Agent --> Requests
    Agent --> Knowledge
    Knowledge --> Ollama
    Knowledge --> DB
    Pages --> Requests
    Pages --> Staff
    Pages -- "keys tried before they are saved" --> Slack
    Pages --> Settings
    Channels --> Settings
    Channels --> SlackAdapter
    Channels --> EmailAdapter
    Channels --> WidgetAdapter
    Settings --> DB
    Pages -- "links of the accounts" --> Accounts
    Turn --> DB
    Requests --> DB
    Staff --> DB
```

| Package         | Role                                                                                                                                                                                         | Depends on                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `packages/core` | Data model, migrations, request operations and the access rule, classification and duplicate calls to Ollama or the OpenAI API, knowledge base, team accounts. Knows no channel and no agent | PostgreSQL, Ollama                                                                    |
| `apps/server`   | Server: the Slack, Email and widget adapters, the classification, the check of the answers, the retries and the recovery of unhandled messages                                               | `packages/core`, the agent                                                            |
| `apps/agent`    | Agent built with eve, in its own process: its instructions, its tools and the internal route the server calls with the password of the agent                                                 | `packages/core`, Ollama                                                               |
| `apps/web`      | Web interface of the team: pages rendered on the server, sign-in, review actions, links of the accounts sent by email                                                                        | `packages/core`, and optionally the SMTP server of the mailbox that sends these links |

Dependencies only point to the business core: the adapters, the agent and the web interface can change without touching it, and the core is tested alone against a real database. The server and the agent are two processes: eve runs an agent as its own server, and the server reaches it over HTTP, on the internal network only ([decision 012](decisions/012-eve-agent.md)). What they send each other is defined once, in `packages/core/src/agent/protocol.ts`, and checked on both sides.

## Path of a message

```mermaid
sequenceDiagram
    participant C as Channel (Slack or Email)
    participant A as Adapter
    participant H as Message handler
    participant G as Agent (eve)
    participant K as Business core
    participant M as Model (Ollama or OpenAI API)

    C->>A: new message
    A->>K: store it once, with its conversation (storeInboundMessage)
    A->>C: acknowledge (👀 on Slack, seen flag on email)
    A->>H: handle it, in the turn of its sender
    H->>K: identify the sender and the project by fixed rules (prepareTurn)
    H->>M: classify: type, priority, title, summary, confidence
    H->>K: find open requests that may repeat it
    H->>M: judge the duplicate candidates
    H->>G: run the agent for this sender, with the information computed above
    G->>M: calls of the model, at most 8
    G->>K: tool calls: create, add a message, clarify, find, status...
    G->>H: answer and what each tool did
    H->>G: rejected answer: write it again, once
    H->>G: end the session of the message
    H->>K: mark the message as handled, and keep its answer
    H->>A: answer, checked by the code
    A->>C: answer in the thread
    A->>K: mark the answer as sent, and store it, tied to the message it answers
```

1. **Storing.** The adapter stores the message before anything else, with its original payload, so it is never lost and can always be traced back to its source. A message already stored, such as an event Slack sends twice, is ignored, except for the files that only the second one names.
2. **Trust.** The adapter tells whether the channel verified the sender: Socket Mode for Slack, a DMARC result from the receiving mail server and the signature of the company of the sender (DKIM) for email. The model never decides it.
3. **Fixed rules.** The sender is matched to a contact, and the project is found, in this order, from a channel dedicated to a project, a project key in the message, or the only project of the sender. Several possible projects make it ambiguous, and the agent may not pick one.
4. **Classification.** A separate call to the model gives the type, priority, title and summary, with a confidence read from its token probabilities. Thanks and advertisements stop here.
5. **Duplicates.** Open requests of the sender that share words or spelling with the message are given to the model, which names the one about the same problem, or none. Once a request is filed, it is compared the same way, and by meaning, with those of everyone: a link is made for the team only.
6. **Agent.** A sender who wrote too much skips the steps 4 to 6: their message goes to a person as it is ([decision 007](decisions/007-duplicates-and-reliability.md#messages-given-to-the-model)). Otherwise, the server sends the message to the agent, wrapped as untrusted text, with the information computed above and the verified sender. The agent builds its tools for this sender only, acts on the message, looks up what the answer needs, and writes the answer, in 8 steps at most and within a time limit ([limits of a run](agent.md#limits-of-a-run)). It returns its answer and what each tool did.
7. **Answer.** The server checks the answer of the agent before it is sent. A rejected answer is written again once, in the same session of the agent, with the reasons. When no answer passes the check, the server writes it from what the tools did ([decision 009](decisions/009-agent-answers.md)). Then it ends the session of the message, and eve deletes what it stored about it.
8. **Safety net.** A message the agent left unhandled is filed for a person. A failure is retried after 1 and 5 minutes, then given to a person, and the sender gets the reference of the request. At startup, each channel takes up again the messages stored but not handled, and the answers not sent.

The steps 3 to 7 are detailed in [`agent.md`](agent.md), the protections in [decision 003](decisions/003-agent-tools-security.md), and the duplicates and retries in [decision 007](decisions/007-duplicates-and-reliability.md).

## Settings of the channels

The settings of a channel come from the environment of the installation, or from the web interface, which wins. They go through the database, since the two programs share nothing else:

1. An administrator gives the keys. The web interface tries them, encrypts them with `SETTINGS_SECRET` and saves them (`apps/web/src/channels.ts`, `packages/core/src/settings/`). It has no right to read them back.
2. The server looks for changes every 5 seconds (`apps/server/src/channels.ts`). For Slack and the mailbox, it stops as for an update, and Docker starts it again with the new keys. The widget takes its new sites and keys while it runs.
3. The server writes the state of each channel at each change and every 30 seconds (`channel-states.ts`), and the pages show it. After two minutes without a word, they say that the server does not answer.

The agent takes no part in this and never gets the secret. The reasons are in [decision 008](decisions/008-web-interface.md#revision-the-channels-plugged-in-from-the-pages-december-2026).

## Data

Every request keeps its provenance and its full history: the messages it comes from, on which channel and from whom, its classification with the model and its confidence, and every change, made by the agent, the system or a named person. The history can only grow: the database refuses to change or delete an event. The tables are described in [`data-model.md`](data-model.md).

The programs connect with three restricted database roles, never as the owner. The web interface uses `request_agent_app`: it reads, adds and updates rows, and deletes only the links between projects, people and channels and the sites of the widget, which the administration pages remove. It writes the keys of the channels without the right to read them. The server and the agent, which read messages written outside the company, use `request_agent_server`: it gets only the tables and columns their work needs, and nothing on the accounts of the team. The daily purge uses `request_agent_purge`: it finds and deletes what is too old, and can read neither the messages nor the people. None can change the schema or rewrite the history. Only the owner, used by the migrations and the maintenance commands, deletes the rest.

## Observability

- **History of each request:** every decision of the agent is an event with its details, such as the classification, the model, the version of its instructions, the confidence and the reasons of a review. The web interface shows it.
- **State of the channels:** the administrators see it in the web interface, with what to do when one does not work.
- **Logs:** the server writes one line per event on its standard output: the connection of each adapter, every failure with its message, and each run of the agent that a limit cut. Tool inputs and message texts are not logged: every error goes through `describeError` (`packages/core/src/describe-error.ts`), which leaves out the values of a failed query, the answers of the model it quotes and the email addresses, and bounds its length. Messages are named by their ID in the database. The agent writes the failures of its tools on its own output, described the same way, which is also all the model learns about them. The web interface adds where the code failed to an unexpected error, without its text.
- **Measures:** `pnpm eval:classification` and `pnpm eval:duplicates` measure the model on labeled messages, so a change of model or instructions can be compared. `pnpm eval:agent` measures the agent with the real model and computes its limits.

## Adding a channel

A new channel, such as Microsoft Teams, is a new adapter in `apps/server`. The agent, the tools and the business core do not change. The adapter must:

1. Add the channel to the `channel` enumeration in `packages/core/src/db/schema.ts`, and generate the migration with `pnpm db:generate`.
2. Store each message received with `storeInboundMessage`, giving its conversation (thread) and its unique external ID, so a message delivered twice is stored once.
3. Decide whether the channel verified the sender, from what the channel itself proves, never from the content of the message.
4. Create the inbox of the channel with `createInbox` (`apps/server/src/inbox.ts`), telling it how to read a stored message, who wrote it, and how to send its answer, then give it each stored message with `accept`. The inbox does the rest: people the company knows are handled apart from strangers, a failure is retried and then filed for a person, and what a restart interrupted is taken up again.
5. Tell the server when the channel connects, loses its connection or is refused, with the functions of its `ChannelContext` (`apps/server/src/channel.ts`), so the web interface shows its state.
6. Give, with the function that sends the answer, the one that stores it with `storeOutboundMessage`, with `inReplyTo` set to the external ID of the message it answers. The answer is then sent once, even when the database is down just after.
7. When storing a message fails, let the channel give it again: do not acknowledge it.
8. Give its settings in `apps/server/src/channel-plans.ts` and its start in `apps/server/src/main.ts`: `runChannels` (`apps/server/src/channels.ts`) starts it only when it is set, like Slack and Email.

The Slack adapter (`apps/server/src/slack/`), the Email adapter (`apps/server/src/email/`) and the web widget (`apps/server/src/widget/`, [decision 011](decisions/011-web-widget.md)) follow these steps, and their tests show how to test an adapter with a fake channel. The widget was added this way, without changing the agent: its answer is stored in the conversation, which the browser reads.
