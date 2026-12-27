# 007 — Duplicates, review queue and reliability

- Status: accepted
- Date: 2026-10-29

## Context

The brief asks to avoid, as much as possible, several requests for the same problem, to let a person validate what the agent is unsure of, and to follow requests over time (brief, sections 4 and 6). A message received while the model is down or the server restarts must not be lost.

## Finding duplicates

Measured with 24 fictitious messages against 84 requests per project: 8 repeated an existing request in other words, 14 were about close but different problems, such as PayPal next to card payments, and 2 were not requests.

| Option                                                         | Assessment                                                                                                                                                                                                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Full-text search alone                                         | The request about the same problem came first 7 times out of 8, but scores of duplicates (0.008 to 0.043) and of different problems (up to 0.035) overlap: no threshold can decide                                 |
| Trigram similarity alone (`pg_trgm`)                           | Same: "filtrer par date de création" scored 0.466 against "filtre par plusieurs villes", more than any true duplicate (at most 0.354)                                                                              |
| Embeddings with `pgvector`                                     | Would find duplicates that share no word, but needs an embedding model that is not installed. Kept for the knowledge base (P3)                                                                                     |
| **Both searches to find candidates, then the model to decide** | **Chosen.** The 5 best of each search, at most 8, contained the duplicate 7 times out of 8. Given them, the model took the right decision for all 24 messages, with a confidence read from its token probabilities |

The judge is measured again with `pnpm eval:duplicates`. The miss of the candidate search, "régler par CB" next to "paiement par carte bancaire", shares no word stem and is the main limit.

## What happens to a duplicate

The confidence of the model on the right duplicates ranged from 0.56 to 0.92. Adding a message to the wrong request would hide it from the team, while an extra review only costs a check, so:

- with a confidence of at least the review threshold (0.8), the message is added to the existing request;
- below it, a new request is filed, linked to the candidate (`duplicate_of_request_id`), and waits for a review with the reason `POSSIBLE_DUPLICATE`.

With this threshold, 3 of the 9 duplicates were added at once and 6 went to review, all linked to the right request.

Candidates are only the open requests of the identified project that the sender can reach, so the check never reveals other requests, and an unverified sender gets none. By email and in the widget, these are the requests of the sender only.

## Review queue

Three operations of the business core serve the web interface: list the requests waiting for review with their reasons, review a request with optional corrections (type, priority, project, status), and mark a request as a duplicate, which closes it. Each one is recorded in the history as an action of a person. These operations do not check who calls them: the web interface decides who may use them.

## Reliability

| Option                                                           | Assessment                                                                                                                          |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Deduce unhandled messages from the data                          | A thanks message gets neither a request nor an answer, so it would look unhandled forever                                           |
| **A `handled_at` marker and an attempt counter on each message** | **Chosen.** Explicit, cheap, and readable after a restart. Messages stored before the change are marked as handled by the migration |

- An attempt is counted when it starts, so a message that stops the whole server is not handled forever.
- A failed message is retried after 1 minute, then after 5 minutes. After the third failure, it is given to a person, and the sender receives the reference in a sentence written by code. When an attempt had already filed a request, such as when the model stops before it writes its answer, that request waits for a person, and no second one is made. Otherwise the message becomes an `OTHER` request with no confidence.
- At startup, each channel takes up again the messages that were stored but not handled, in their order, then the answers that were not sent. A message already handled is not handled twice, even when the channel delivers it again.
- A connection to the database that is lost, waiting or in the middle of a transaction, such as when PostgreSQL restarts, fails the work that used it, and never stops the process. It is replaced by a new one. `drizzle-orm` 0.45 keeps the connection of a transaction whose first statement failed: it is given back after a second, or ten of them would leave no connection to anyone.
- A database that is down never loses a message. At startup, the waiting messages are listed again every 5 minutes until it answers. A message whose turn comes meanwhile waits too, and Slack or the mailbox gives again a message that could not be stored. An email that the database refuses three times while it answers is given to the team as an unreadable one ([decision 006](006-email-connection.md#emails-that-cannot-be-read)), so it does not stop the next ones.

### Order of the messages

The model takes minutes on a CPU, so the order in which messages are handled decides how long people wait. Anyone can write to the mailbox or the widget.

| Option                                                                        | Assessment                                                                                                                                                                             |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One message at a time, in their order of arrival                              | A hundred emails of a stranger make every client wait for hours                                                                                                                        |
| Refuse strangers when many messages wait                                      | A new client, or one who writes from another address, is lost                                                                                                                          |
| A library of job queues over PostgreSQL, such as `pg-boss`                    | Made to share work between several servers. The messages table already says what waits, and one server handles a channel: a second list of the same work could disagree with the first |
| **The messages table as the queue, and two lanes in memory for each channel** | **Chosen.** People the company knows, proved by the channel, never wait for strangers, and nobody is refused. The memory only holds identifiers, so a restart loses nothing            |

In a lane, one message is handled at a time, and each sender has their turn, so someone who writes fifty messages does not make the others wait for all of them. The messages of one person are handled in their order, a message waiting to be retried included. Finding who wrote an email can take a question to the DNS, and sending an answer can fail for hours: both have a lane of their own. When both lanes work, a model on a CPU serves two messages at once, each one slower.

## Consequences

- A new request costs one more call to the model when its project has open requests: about 35 s on a CPU.
- Checked with the real model: an email repeating REQ-0004 in other words was added to it with no new request, and an email stored just before the server was killed was handled once after the restart.
- The retries while Ollama is down are covered by tests, not by a real run, since stopping Ollama would also stop another program using it on the development machine.

## Sources

- [PostgreSQL `pg_trgm`](https://www.postgresql.org/docs/18/pgtrgm.html) and [`unaccent`](https://www.postgresql.org/docs/18/unaccent.html)
- [PostgreSQL full-text search ranking](https://www.postgresql.org/docs/18/textsearch-controls.html)
- [Ollama chat API, `logprobs`](https://docs.ollama.com/api/chat)
