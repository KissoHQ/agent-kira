# How the agent handles a message

This page describes what happens to a message received by the agent, how it is classified, when a person must check the result, and how the classification is measured. The security rules of the tools are described in [decision 003](decisions/003-agent-tools-security.md), and the choice of the confidence measure in [decision 004](decisions/004-classification-confidence.md).

## Steps

1. **The channel adapter stores the message**, with its conversation, and tells whether the channel verified its sender.
2. **The code identifies the sender and the project**, with fixed rules: a channel dedicated to a project, then a project key written in the message, then the only project of the sender. When several projects remain possible, the project is ambiguous.
3. **The classifier reads the message**, the last 4 messages of its conversation, and the reference, status and title of the 10 latest requests its sender made themselves, whatever their status: a new conversation about one of them is then a follow-up, not a new request. A sender who is not verified has none. In one call to the model, without tools, it gives the type, the priority, the request that a follow-up continues, whether the message is clear, a title and a one-sentence summary. Its confidence is read from the probabilities of the tokens of the type and of "clear", not written by the model. If this step fails, nothing is written.
4. **The code looks for an open request about the same problem.** When the classifier named the request that a follow-up continues, this one is kept, even closed. Otherwise the code takes candidates from the open requests of the sender, by words and by spelling, and the model says which one is about the same problem, if any. Once a request is filed, the server compares it with those of everyone, for the team only. See [Duplicates](#duplicates).
5. **The agent acts, then answers.** It receives the information computed by the code (today's date, sender, project, classification, request already linked to the conversation) and calls the tools: file the message, add it to an existing request or ask which project. Then it looks up what the answer needs, passes to the team what it cannot answer, and writes the answer. A clarification question ends the run: it is the answer, checked like the others.
6. **The code makes sure no message is lost.** A follow-up that the agent did not add to its request is added to the request of its conversation, or to the one it continues. A question that got no answer which can be sent is passed to the team. A message still filed under no request, and not clearly `OTHER`, is filed for a review, with the reason `UNHANDLED`, unless it only asked a question that got its answer. If handling fails, for example while the model is down, the message is handled again after 1 minute, then after 5 minutes. After the third failure, it is given to a person: on the request an attempt had already filed for it, or on a new one without classification. See [Reliability](#reliability).
7. **The code checks the answer before it is sent.** It refuses a request that no tool returned, codes and tool names, promises that nobody keeps, a claim that the question was passed to the team when it was not, a link, an address or a phone number that neither the message nor a help article gave (the title of a request never counts: a stranger may have written it), "tu", and titles such as Madame or Monsieur. A refused answer is written again once, with the reason. When no answer passes, the code writes it from what the tools did: the reference, the message added to a request, the status or the requests found. See [decision 009](decisions/009-agent-answers.md). No answer is sent for a message that is clearly `OTHER` and asks nothing, such as thanks, which also avoids loops of automatic replies by email.

The agent makes at most 8 steps per message, each one a call to the model, and 9 calls with the answer written again after a rejection (see [Limits of a run](#limits-of-a-run)). It runs in its own process, built with eve ([decision 012](decisions/012-eve-agent.md)): the server sends it each message and gets back its answer and what each tool did. Thinking mode is turned off, because it more than triples the answer time on a CPU. Answers are written in the language of the message, addressing the sender with "vous" in French. An answer takes 2 to 7 minutes on the development machine with Ollama, and a few seconds with OpenAI.

## Limits of a run

Three limits stop a run of the agent that would not end:

- **The step limit**: 8 calls of the model for the turn that handles the message, and 9 for the message with its rewrite. A hook of the agent counts the calls in the session of the message, which survives a restart, and stops the turn before the call that goes past the limit. The rewrite after a rejected answer is one more turn in the same session, which the limit of the message counts.
- **The time limit**: `AGENT_TIMEOUT_SECONDS`, 2000 s by default, for the whole run, its rewrite included. The agent stops the model when the time runs out. A run cut by it keeps what its tools did; the server writes the answer and files the message for a person.
- **No other time limit**: `fetch` of Node.js gives up on an answer that has not started after 300 s, whatever the settings above. A model on a slow machine starts its answer later than that, so KIRA calls every model with the HTTP client of Node.js, which only stops at the limit set.
- **The context window**: the text that the model reads and writes in one call, 8192 tokens with Ollama and 32,768 with a service of the OpenAI kind, which does not tell its own: use a model that holds at least as much. With Ollama, KIRA sends it with every call of the classifier and of the agent, so Ollama keeps the model loaded between them. Without it, Ollama chooses 4096 tokens on a CPU, which the prompts of the agent overflow: the model then stops in the middle of its answer. eve summarizes the conversation when it fills 90% of the window: 7373 tokens with Ollama.

An answer that a limit cut is never sent. The server logs a warning, with the limit that cut it, for each run stopped by one of them. Frequent warnings mean that the limits do not fit the machine that runs the model.

`pnpm eval:agent` builds and starts the agent of `apps/agent`, with the model set by `MODEL_PROVIDER` (a paid one with OpenAI), on a temporary database dropped at the end, then has it handle the 14 fictitious messages of [`apps/server/eval/agent-messages.json`](../apps/server/eval/agent-messages.json). Stop `pnpm agent` first: both use the folder where eve keeps its sessions. For each message, it reports the calls to the model, the answers refused, the limit that cut the run, the largest prompt, the slowest calls and the answer to the sender, to read one by one. Then it computes the limits from these measures:

- the time limits: `CLASSIFICATION_TIMEOUT_SECONDS` from the slowest classification, `EMBEDDING_TIMEOUT_SECONDS` from the slowest turn of a message into a vector, and `AGENT_TIMEOUT_SECONDS` from 9 calls (8 steps and a rewrite) as slow as the slowest one;
- the context window: the largest first prompt, grown 8 times by the largest growth measured between two calls, plus the longest answer.

These measures handle one message at a time. In use, a model on this machine can also have the message of a stranger next to the one of a known person ([decision 007](decisions/007-duplicates-and-reliability.md#order-of-the-messages)): their calls then wait for each other, and a run of 9 slow calls can be cut by the time limit. Raise the limits when the log shows such cuts.

It takes about 50 minutes on a CPU, so it is not part of `pnpm test`. Measured on the development machine, with `ornith:9b` and the first 12 messages, before the classifier named the request of a follow-up:

- all 12 messages were handled, no run was cut, and no message needed more than 4 steps;
- the model wrote its answer again in 8 messages; in 4 of them, the second answer was rejected too, and the server wrote the answer;
- the slowest classification took 70 s, under the 300 s set;
- the slowest call of the agent took 208 s, the first one, which loads the model: 9 such calls take 1877 s, under the 2000 s set;
- the largest prompt had 4081 tokens. The longest run allowed needs at least 7612: the 8192 set are enough, but such a run would go past 7373 tokens, where eve summarizes the conversation.

Measured with `gpt-6-sol` on the 14 messages, on 2026-12-27:

- no answer was refused and no run was cut;
- a follow-up written in a new conversation was added to its request, and "Le portail." got a question and was filed for a person;
- the largest prompt had 3560 tokens. The longest run allowed needs 8342, well under the 32,768 set. It is more than the 8192 of Ollama: measure `ornith:9b` again before it is used in production.

## Request types

| Type              | Meaning                                                                                                                                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUG`             | Something does not work as it should: an error, a crash, wrong data, or a behavior that differs from what was delivered. The sender reports a defect.                                                                                     |
| `FEATURE_REQUEST` | Asks for a capability the product does not offer at all yet, such as a new module, screen, integration, channel or kind of data.                                                                                                          |
| `CHANGE_REQUEST`  | Asks to modify or replace something already decided or delivered: a business rule, a text, a value, a design, the scope or the schedule.                                                                                                  |
| `EVOLUTION`       | Asks to improve a feature that already exists and works: add an option, a field, a filter, a sort or a column to it, show more, or make it faster or easier to use. Nothing is broken.                                                    |
| `SUPPORT`         | Asks for help to use, configure or access the product, or asks a question about how it works. No defect is reported.                                                                                                                      |
| `FOLLOW_UP`       | Refers to a problem or request already reported, for example with words such as again, still, as reported or regarding my request, to add information, insist or say the problem is still there, even if it also asks where things stand. |
| `STATUS_REQUEST`  | Only asks for the status or progress of a request already made, without adding anything else.                                                                                                                                             |
| `OTHER`           | Anything else: thanks, greetings, meeting logistics, unrelated or unsolicited messages.                                                                                                                                                   |

The model receives these definitions word for word. They are defined once, in [`packages/core/src/classification/taxonomy.ts`](../packages/core/src/classification/taxonomy.ts).

## Priorities

| Priority   | Meaning                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `CRITICAL` | The product is down, data is lost or exposed, or users cannot work at all, with no workaround.        |
| `HIGH`     | An important feature is broken for many users, or a deadline is at risk, or the workaround is costly. |
| `MEDIUM`   | A limited problem with a workaround, or a normal request without urgency.                             |
| `LOW`      | A cosmetic issue, a minor improvement or an idea, with no impact on the work.                         |

The priority stays empty when the message does not tell enough to estimate it.

## Human review

A request waits for a person (`needs_review`) when at least one of these is true:

| Reason                | When                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `LOW_CONFIDENCE`      | The message is not clear, or the model is not sure of its type: its confidence is below the threshold               |
| `PROJECT_AMBIGUOUS`   | Several projects are possible                                                                                       |
| `PROJECT_UNKNOWN`     | No project could be identified                                                                                      |
| `UNVERIFIED_SENDER`   | The channel could not verify who sent the message                                                                   |
| `POSSIBLE_DUPLICATE`  | The request may repeat another open one, of the same person or of someone else: a person confirms it or not         |
| `UNHANDLED`           | The agent did not file the message, or it could not be handled after three attempts                                 |
| `TOO_MANY_MESSAGES`   | Its sender, or strangers together, wrote more than the model is given. These requests come last in the review queue |
| `QUESTION_TO_SENDER`  | The agent asked the sender for details: a person takes over if no answer comes                                      |
| `CLARIFICATION_LIMIT` | The agent asked its two questions, and something is still missing                                                   |
| `CHANGED_BY_AGENT`    | The agent changed the request, as its sender asked                                                                  |
| `UNREADABLE`          | The email could not be read: the request tells how to find it in the mailbox                                        |
| `UNPLUGGED`           | An administrator unplugged the channel before the answer: nobody answered the sender                                |
| `QUESTION_FOR_TEAM`   | The agent passed a question or a wish of the sender to the team                                                     |
| `REPLY_AFTER_CLOSING` | The sender wrote about a request that was resolved or closed, or a person moved a message to it                     |
| `MOVED_MESSAGE`       | A person made the request of a message filed in the wrong one                                                       |

The threshold is 0.8 with Ollama and 0.99 with a service of the OpenAI kind; `CLASSIFICATION_REVIEW_THRESHOLD` changes it, between 0 and 1. The code decides the review, never the model.

A message classified `OTHER` with a confidence above the threshold, such as thanks or an advertisement, is not filed as a request, but a reply of an unverified visitor of the widget is always added to the request of its conversation. When it asks nothing, the agent is not run, which saves its calls; when it asks a question, the agent answers it. The message stays stored with its conversation. Below the threshold, it is filed for a person to check.

The team works through the review queue in the web interface (`pnpm web`, see [decision 008](decisions/008-web-interface.md)), with the operations of the business core: list the requests waiting for review, with their reasons; review a request, optionally correcting its type, priority, project or status; confirm or reject a duplicate; move a message filed in the wrong request; and close at once the requests left by too many messages. Each of them is recorded in the history as an action of a person (`REVIEWED`, `UPDATED`, `MARKED_DUPLICATE`, `DUPLICATE_REJECTED`, `MESSAGE_MOVED`, `STATUS_CHANGED`).

## Duplicates

A message is compared, unless it is a `STATUS_REQUEST`, `OTHER` or a follow-up written in the conversation of its request, with open requests only (`NEW`, `IN_PROGRESS`, `WAITING_FOR_INFO`). Why each person keeps their own request is in [decision 007](decisions/007-duplicates-and-reliability.md#what-happens-to-a-duplicate).

**Before the agent, with the requests of the sender.** Someone who writes twice about the same problem gets one request, and a follow-up written in a new conversation joins the request it continues. When the classifier already named that request, this check is skipped:

1. The 5 best of their requests by full-text search and the 5 best by trigram similarity, at most 8 in all, are the candidates. A sender who is not verified has none.
2. The model reads the message and the candidates, and names the request about the same problem, or none. Its confidence is read from the probabilities of its answer.
3. With a confidence of at least the review threshold, `create_request` adds the message to that request instead of filing a new one, and the answer says so. Below it, a new request is filed, linked to the candidate, and waits for a review with the reason `POSSIBLE_DUPLICATE`.

**After the agent, with the requests of everyone.** The candidates are those of the project, and those without a project, by words, by spelling and by meaning. The vectors of the requests are computed with the embedding model of the knowledge base and kept in `request_embeddings`. The model names one, or none, as above. The request is linked to it (`duplicate_of_request_id`) and waits for a review: only a person of the team confirms (`duplicate_confirmed`), whatever the confidence. The agent is not told, nor is the sender: for them, the request does not look like it waits for a person. What a flood left (`TOO_MANY_MESSAGES`) is not compared.

A confirmed duplicate follows the status that the team gives to its original, and points straight to an original that is not itself a confirmed duplicate, so no chain or loop forms: when a request becomes a duplicate, the requests linked to it are linked to its original.

Measured with `ornith:9b` on 24 messages against 84 requests per project. The candidate search by words and spelling found the request about the same problem 7 times out of 8: the miss shares no word with it ("régler par CB" next to "paiement par carte bancaire"). On 10 messages written without the words of the request they repeat, it found 2, and 6 with the meaning. Given the candidates, the model took the right decision for all 24 messages: it recognized the 9 duplicates among them, and named no request for the 15 others, including close but different problems such as PayPal next to card payments. Its confidence on the right duplicates ranged from 0.56 to 0.92, so with the threshold of 0.8, 3 messages would be added to a request of the same person and 6 filed for review, linked to the right one. The instructions used when the candidates are of several projects are as good: the same 24 decisions are right with `gpt-6-sol`, on 2026-12-28. Adding a message to the wrong request would hide it, while an extra review costs a click, so the threshold stays prudent. The check takes about 35 s per message on a CPU. With `gpt-6-sol` and its threshold of 0.99, the 24 decisions are right too: 8 messages would be added to a request of the same person, all to the right one, and 1 filed for review. With `text-embedding-3-small`, the search by meaning alone puts the right request among the first 4 of 108 for all 9 duplicates.

```bash
pnpm eval:duplicates
```

measures the judge again on these messages and their candidates, kept in [`packages/core/eval/duplicates.json`](../packages/core/eval/duplicates.json).

## Reliability

Each inbound message records when it was handled (`handled_at`) and how many attempts started (`handling_attempts`):

- A message is marked as handled only once the agent handled it, or once it was filed for a person. A message still unhandled when the server restarts is handled again, from what was stored at its reception.
- A failed attempt is retried after 1 minute, then after 5 minutes. After the third failure, the request that an attempt filed for the message waits for a person, with the reason `UNHANDLED`; when no attempt filed it, it becomes an `OTHER` request with no confidence, or joins the request of its conversation when it is a reply of an unverified visitor of the widget. The sender receives the reference either way, in a sentence written by code, without the model.
- Automatic emails, such as out-of-office replies, are marked as handled as soon as they are stored.

## What the agent does

| Classification                    | Action                                                                                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FOLLOW_UP` or `STATUS_REQUEST`   | Finds the request it is about: the one linked to the conversation, a reference written in the message, the one the classifier or the duplicate check found, then a search. Adds the message to it, and gives the status for a status request |
| Another type, project identified  | Files the message as a new request                                                                                                                                                                                                           |
| Another type, project not clear   | `create_request` refuses to guess (`PROJECT_AMBIGUOUS`), and the agent asks the sender which project, with `request_clarification`                                                                                                           |
| Repeats an open request           | `create_request` adds the message to it, when the model is confident enough                                                                                                                                                                  |
| `OTHER`, confident, no question   | Nothing: the agent is not run, nothing is filed and no answer is sent. In the widget, the reply of an unverified visitor still joins their request                                                                                           |
| `SUPPORT` on how to use a product | `search_knowledge_base` finds the help articles of the sender's projects. When one answers, the agent answers from it and files nothing; otherwise it files the message ([decision 010](decisions/010-knowledge-base.md))                    |
| A question the data cannot answer | `forward_to_team` records it on the request it is about, which goes to the review queue                                                                                                                                                      |
| Unverified sender                 | Only files the message, which waits for a review. In the widget, a reply is added to the request of its conversation, which waits for a review again                                                                                         |

When `create_request` files a message, the type, priority, title and summary come from the classification, and the description is the message itself. The agent cannot change them: it only chooses the project when none was identified.

## Clarification requests

`request_clarification` records the question in the history of the request (`CLARIFICATION_REQUESTED`), sets its status to `WAITING_FOR_INFO` and sends it to review. The question is the answer sent to the sender.

When the requester answers in the same conversation, the agent adds the answer to the request, and the status goes back to `NEW`. If the answer names a project the requester may use, such as "c'est le SHOP", a request filed without a project gets it, and the change is recorded in its history. Only an answer from the requester does that, or, for the status, a reply in the conversation of the widget that created the request. The agent asks at most 2 questions per request: after that, the request is left to a person.

## Decision history

Each new request gets a `CLASSIFIED` event that records how the decision was made:

```json
{
  "type": "BUG",
  "priority": "HIGH",
  "confidence": 0.93,
  "threshold": 0.8,
  "reviewReasons": [],
  "model": "ornith:9b",
  "promptVersion": "e5beee2e39b3"
}
```

`promptVersion` identifies the instructions given to the classifier, so decisions made with different instructions can be told apart.

## Measuring the classifier

Five sets of fictitious messages are in [`packages/core/eval/`](../packages/core/eval/):

- `classification-dev.json`, 40 messages, used to write and adjust the definitions;
- `classification-holdout.json`, 40 other messages, written before any adjustment and never used to change anything. They give the expected quality on new messages.
- `classification-hard.json`, 24 messages labeled before their first measure: typing mistakes, irony, two subjects in one message, another language, or an order given to the model;
- `classification-vague.json`, 12 messages that nobody could act on, such as "Le portail.", used to write the question about clear messages;
- `classification-vague-holdout.json`, 12 other vague messages and 12 clear ones as short, written before their first measure.

The first three are labeled with their type, and their follow-ups with the request they continue; the last two only say whether the message is clear.

Each message comes with requests that its sender already made; `--alone` leaves them out.

The command runs the real classifier on the first two sets, or on those named. It takes more than an hour on a CPU with Ollama; it is paid with OpenAI:

```bash
pnpm eval:classification            # dev and holdout
pnpm eval:classification hard       # these sets: hard, vague, vague-holdout
```

It reports the share of right types, how well the confidence separates right from wrong answers (AUROC: 0.5 is chance, 1 is perfect), whether the right request is named for a follow-up, and what the threshold lets through.

Results of `ornith:9b`, with a threshold of 0.8:

| Set                        | Right type | Confidence AUROC | Handled without review | Right among them | Mistakes sent to review |
| -------------------------- | ---------- | ---------------- | ---------------------- | ---------------- | ----------------------- |
| Working messages (dev)     | 83 %       | 0.95             | 31 of 40               | 30 of 31         | 6 of 7                  |
| Control messages (holdout) | 83 %       | 0.83             | 29 of 40               | 28 of 29         | 6 of 7                  |

These results were measured before the classifier received the earlier requests of the sender, named the one a follow-up continues and told whether a message is clear: a new measure is needed before `ornith:9b` is used in production. A classification took about 1 minute per message on the development machine.

The same messages, the 24 of `classification-hard.json` and the 24 of the [duplicate check](#duplicates), with the models of OpenAI (`MODEL_PROVIDER=openai`), measured on 2026-12-27 to choose the model, before the classifier told whether a message is clear. The first three columns are the right answers over three runs, one run for the hard messages:

| Model           | Working messages (dev) | Control messages (holdout) | Duplicates | Hard messages | Median time |
| --------------- | ---------------------- | -------------------------- | ---------- | ------------- | ----------- |
| `gpt-6-sol`     | 120 of 120             | 120 of 120                 | 72 of 72   | 24 of 24      | 1.2 s       |
| `gpt-6.1-terra` | 120 of 120             | 120 of 120                 | 72 of 72   | 24 of 24      | 1.7 s       |
| `gpt-6-luna`    | 114 of 120             | 119 of 120                 | 72 of 72   | 24 of 24      | 1.1 s       |
| `gpt-4.1-mini`  | 117 of 120             | 114 of 120                 | 71 of 72   | 23 of 24      | 1.3 s       |

`gpt-6-sol` is the model to use: no mistake, and it can run the agent too, unlike `gpt-6.1-terra`, whose tools need another API. On the messages of `pnpm eval:agent`, none of its answers was refused in three runs. `gpt-4.1-mini`, which OpenAI stops on 2027-01-14, told a sender that the portal has no mobile application, which no article says.

**The threshold depends on the model.** `gpt-6-sol` is sure of the type of vague messages too, such as "Le portail.": the classifier therefore also says whether the message is clear, and its confidence counts both ([decision 004](decisions/004-classification-confidence.md#revision-messages-that-are-not-clear-december-2026)). Measured with the instructions in use and the threshold of 0.99:

| Messages                                        | Result                                                   |
| ----------------------------------------------- | -------------------------------------------------------- |
| 104 labeled with a type (dev, holdout, hard)    | 104 right types, 2 sent to a review                      |
| 25 follow-ups among them                        | 24 with the right request named; the last one names none |
| 12 vague ones (vague)                           | 8 sent to a review                                       |
| 12 vague ones never used before (vague-holdout) | 12 sent to a review                                      |
| 12 clear ones as short (vague-holdout)          | None sent to a review                                    |

## Limits

- The evaluation messages are fictitious and few: 104 in all. The best models make no mistake on them, so they no longer tell these models apart. The threshold is a starting point, to check again with real messages.
- The boundary between `EVOLUTION` and `FEATURE_REQUEST` is the most frequent mistake. These mistakes usually have a low confidence, so they go to review.
- A few short messages meant as vague pass for clear ones: 2 to 4 of the 12 of `classification-vague.json` at 0.99, depending on the run. On 2026-12-28, they were "La recherche ne trouve pas les anciens clients." and "On ne peut pas trier la liste des commandes.", which a team can act on.
- A follow-up can still look like a new request: when its sender was not verified and did not reply in the conversation of the widget that created it, when it is about the request of a colleague, or when the request is older than the 10 latest.
