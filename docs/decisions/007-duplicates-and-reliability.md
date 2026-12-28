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
| Embeddings with `pgvector`                                     | Would find duplicates that share no word, but needed an embedding model, not installed at that time. Added later, see below                                                                                        |
| **Both searches to find candidates, then the model to decide** | **Chosen.** The 5 best of each search, at most 8, contained the duplicate 7 times out of 8. Given them, the model took the right decision for all 24 messages, with a confidence read from its token probabilities |

The judge is measured again with `pnpm eval:duplicates`.

The candidate search missed "régler par CB" next to "paiement par carte bancaire", which share no word. It was measured again on 2026-12-27 on what it is bad at: 10 messages written on purpose without the words of the request they repeat, against the same requests and the 5 they repeat, with 8 candidates at most.

| Candidates                                               | The right request is among them |
| -------------------------------------------------------- | ------------------------------- |
| Words and spelling, as before                            | 2 / 10                          |
| **Words, spelling and meaning (`qwen3-embedding:0.6b`)** | **6 / 10**                      |
| Meaning alone                                            | 7 / 10                          |

**Chosen: the three together.** The embedding model is already there for the knowledge base ([decision 010](010-knowledge-base.md)). Meaning alone finds one more of these 10, but nothing when that model is down: the comparison then goes on with words and spelling. 4 of these 10 are still missed: the comparison helps the team, and does not promise that every duplicate is found.

## What happens to a duplicate

Two people who report the same problem each expect an answer about their own request. The message of one was, at first, added to the request of the other, who could be a colleague on Slack: the first person had no reference of their own, and the team no longer saw how many people were concerned.

| Option                                                             | Assessment                                                                                                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Add the message to the request of the other person                 | Mixes two people in one request, and tells one what the other wrote                                                                       |
| Keep two requests and close the second                             | Its sender reads "closed" while the team still works on the problem                                                                       |
| **Keep one request for each person, linked, with the same status** | **Chosen.** Everyone follows their own request. The team handles the problem once, on the original, and sees how many people reported it. |

- **The same person writes again about their own open request:** with a confidence of at least the review threshold (0.8 with Ollama, 0.99 with a service of the OpenAI kind), the message is added to it. Below it, a new request is filed, linked to the first, and waits for a review with the reason `POSSIBLE_DUPLICATE`. The confidence of the model on the right duplicates ranged from 0.56 to 0.92, so 3 of the 9 were added at once and 6 went to review, all linked to the right request. Adding a message to the wrong request would hide it from the team, while an extra review only costs a check.
- **Someone else reported it:** the request is filed and answered as any other. The server then compares it with the open requests of everyone in the project, and links it to the one about the same problem. A person of the team confirms or rejects the link, whatever the confidence.
- **The sender is never told** that someone else reported the problem: neither the agent nor its answers have this information, so a stranger cannot learn from KIRA what the clients of a company report.
- **A confirmed duplicate follows its original:** it takes its status at once and each time the team changes it, except that it does not wait for information asked to someone else. What the sender of one writes, or a question the agent asks them, changes nothing in the other. The team cannot change its status while it is linked. When its sender writes in it, the line of the original moves up in the list.
- **A confirmed duplicate does not take the project of its original:** the people of this project could then read, on Slack, the request of someone they do not know. The team chooses the project itself.
- **A person can go back:** "Ce n'est pas un doublon" separates the two requests, even after a confirmation, and opens again a request that was over only because its original was.
- **A message filed in the wrong request** is moved by a person of the team to another request of the same sender, or to a new one. The messages of two people are never mixed.

The requests of senders who are not verified, and those whose project is unknown, are compared too: only the team sees the link. A request already linked to another one of the same sender is not compared with those of everyone, even when the team rejects this link.

The comparison runs after the request is stored, so two people who write at the same time are linked as well. When it fails, the log says so and the request stays as it is: the message is not handled again. It costs one more call of the model for each new request, when others are open, and the answer is sent after it: about 35 s later on a CPU.

## Review queue

The operations of the business core serve the web interface: list the requests waiting for review with their reasons, review a request with optional corrections (type, priority, project, status), confirm or reject a duplicate, move a message, and close at once the requests a flood left. A request that was over and gets a message this way waits for a review too. Each one is recorded in the history as an action of a person. These operations do not check who calls them: the web interface decides who may use them.

A message about a request that is resolved or closed puts it back in the queue, with the reason `REPLY_AFTER_CLOSING`: a person decides whether it starts again, even when the agent asks its sender a question. Otherwise, "it is broken again" would be kept in a request nobody looks at.

## Reliability

| Option                                                           | Assessment                                                                                                                          |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Deduce unhandled messages from the data                          | A thanks message gets neither a request nor an answer, so it would look unhandled forever                                           |
| **A `handled_at` marker and an attempt counter on each message** | **Chosen.** Explicit, cheap, and readable after a restart. Messages stored before the change are marked as handled by the migration |

- An attempt is counted when it starts, so a message that stops the whole server is not handled forever.
- A failed message is retried after 1 minute, then after 5 minutes. After the third failure, it is given to a person, and the sender receives the reference in a sentence written by code. When an attempt had already filed a request, such as when the model stops before it writes its answer, that request waits for a person, and no second one is made. Otherwise the message becomes an `OTHER` request with no confidence. When the database refuses the texts of the message, the request is filed without them, and the team reads them in the message. When only the end of the work could not be recorded, the model does not run again.
- At startup, each channel sends the answers that were not sent, and takes up again the messages that were stored but not handled, in their order. A message already handled is not handled twice, even when the channel delivers it again.
- When the server is told to stop, such as for an update, it takes no new message, ends for at most 25 seconds what it is doing, then closes its connections. What is not over is taken up at the next start. Docker leaves it 30 seconds (`stop_grace_period`).
- A mail server can take [10 minutes to say that it got an email](https://datatracker.ietf.org/doc/html/rfc5321#section-4.5.3.2.6), and giving up before would send a second copy. Four answers go out at the same time, each on its own connection, so one that waits does not hold the others. On Slack they go out one by one: a call ends within 30 seconds, and Slack limits [how often an app posts in a channel](https://docs.slack.dev/apis/web-api/rate-limits/).
- An answer is sent once by the server. When it was cut, or the channel stayed silent, between the moment the answer left and the moment it was recorded, the answer may be out: it is tried again, since losing it would be worse. By email, both copies carry the same Message-ID, drawn from the message they answer. On Slack, each answer carries the internal ID of its message, as [metadata](https://docs.slack.dev/messaging/message-metadata/) that people do not see: before another try, the server looks for it in the thread, and only posts it when it is not there.
- A connection to the database that is lost, waiting or in the middle of a transaction, such as when PostgreSQL restarts, fails the work that used it, and never stops the process. It is replaced by a new one. `drizzle-orm` 0.45 keeps the connection of a transaction whose first statement failed: it is given back after a second, or ten of them would leave no connection to anyone.
- A database that is down does not lose the messages received. At startup, the waiting messages are listed again every 5 minutes until it answers. A message whose turn comes meanwhile waits too. An email that could not be stored stays unread in the mailbox. Slack delivers an event again only a few times, so the server also keeps it in memory, in their order and up to 1000 of them, and stores it once the database takes it. One lost by a restart during that time is read again in Slack at the next connection ([decision 005](005-slack-connection.md#revision-messages-sent-while-the-server-is-off-december-2026)). The widget tells the person that their message was not taken. An email whose values the database refuses, or that fails three times while it answers, is given to the team as an unreadable one ([decision 006](006-email-connection.md#emails-that-cannot-be-read)), so it does not stop the next ones.

### Order of the messages

The model takes minutes on a CPU, so the order in which messages are handled decides how long people wait. Anyone can write to the mailbox or the widget.

| Option                                                                        | Assessment                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One message at a time, in their order of arrival                              | A hundred emails of a stranger make every client wait for hours                                                                                                                              |
| Refuse strangers when many messages wait                                      | A new client, or one who writes from another address, is lost                                                                                                                                |
| A library of job queues over PostgreSQL, such as `pg-boss`                    | Made to share work between several servers. The messages table already says what waits, and one server handles a channel: a second list of the same work could disagree with the first       |
| **The messages table as the queue, and two lanes in memory for each channel** | **Chosen.** People the company knows, proved by the channel, do not wait for the messages of strangers, and nobody is refused. The memory only holds identifiers, so a restart loses nothing |

In a lane, one message is handled at a time, and each sender has their turn, so someone who writes fifty messages does not make the others wait for all of them. The messages of one person are handled in their order, a message waiting to be retried included. Only a message whose sender must be checked again can be handled after the next one. A sender who could not be checked at reception is checked again in a lane of its own, since it can take a question to a DNS server that the sender chose. Each answer is sent on its own: one that the channel refuses does not hold back the next ones of the same person. One wait is left: emails are read one after the other, and the check of a sender takes up to 5 seconds at reception.

A model on this machine (Ollama) answers one call at a time. So all the channels together give it at most one message of a known person and one of a stranger at once: with one of each for every channel, calls would wait for five others and exceed the time limits, which were measured on one message. A remote model has no such limit.

### Messages given to the model

Each message costs several calls to the model. With a paid model, a stranger who writes thousands of emails spends the money of the company; with a local one, they keep the machine busy for days.

| Option                                                                                                           | Assessment                                                               |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| No limit                                                                                                         | Anyone who knows the address decides what the model costs                |
| Refuse the messages beyond a limit                                                                               | A real request sent on the day of a flood is lost                        |
| A limit for each sender only                                                                                     | A stranger writes from as many addresses as they want                    |
| **A limit for each sender, each domain and all the strangers; beyond, a request for the team without the model** | **Chosen.** Nothing is lost, and what strangers cost in a day is bounded |

On each channel, a day allows 20 messages of one stranger, 100 of one company domain and 500 of all of them. The verified people of a public mail service, such as Gmail, have nothing in common: they do not share the limit of a domain. In the widget, a stranger only types their email, which proves nothing: their network address counts in place of the domain. The verified senders and the others are counted apart, so writing under the name of a client does not use up the share of this client. The people the company knows are never counted with strangers: their limit, 100 messages an hour each, only stops two programs that answer each other. A message is counted once, whatever the number of attempts, and `+` parts, or dots at Gmail, do not make another sender. The log tells once in a period that a limit is reached. The counts are in memory: a restart clears them, which gives a day of messages again at most.

A flood must not hide the other requests either. The messages of one sender beyond the limit join the open request of their conversation, or the one that gathers those of their day, and the requests made of them come after all the others in the review queue. An email may be written under the name of someone else: when nothing proves its sender, it only joins the requests of emails that nothing proves either. Such a request can hold thousands of messages: its page shows 50 of them at a time, and a new one does not stop the person who is closing it. Once a person reviewed it, the next messages start another one. Someone who writes from thousands of addresses still leaves as many requests at the end of the queue. A person closes them at once, in two groups: those of the senders whose address is proved and who wrote too much themselves, and all the others. The second group is what a flood from many addresses leaves, but a real client is in it too when they wrote once a shared limit was reached, or when someone else wrote too much under their address, so the page says to read the list first. Closing never takes a request that changed since the queue was opened, that a person or the agent already worked on, or that is linked to another one.

The answers have limits of their own, since a mail service closes a mailbox that sends too much: [500 emails a day at Gmail](https://support.google.com/mail/answer/22839). Strangers get 250 of them at most, and one verified stranger 20, so a flood does not deprive the people the company knows of their answers, nor one stranger all the others. A question whose answer is not sent, or is replaced by the fixed notice, is filed for the team: otherwise nobody would read it. When the service still refuses for the day (`550 5.4.5`), the answer is sent again later.

## Consequences

- A new request costs one more call to the model when its project has open requests: about 35 s on a CPU.
- Checked with the real model: an email repeating REQ-0004 in other words was added to it with no new request, and an email stored just before the server was killed was handled once after the restart.
- The retries while Ollama is down are covered by tests, not by a real run, since stopping Ollama would also stop another program using it on the development machine.

## Sources

- [PostgreSQL `pg_trgm`](https://www.postgresql.org/docs/18/pgtrgm.html) and [`unaccent`](https://www.postgresql.org/docs/18/unaccent.html)
- [PostgreSQL full-text search ranking](https://www.postgresql.org/docs/18/textsearch-controls.html)
- [Ollama chat API, `logprobs`](https://docs.ollama.com/api/chat)
