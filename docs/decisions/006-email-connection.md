# 006 — Email connection

- Status: accepted
- Date: 2026-10-29

## Context

The agent watches a dedicated mailbox. For each email it identifies the project, the author and the type, keeps the original email, links the emails of a conversation, and avoids creating several requests for the same problem (brief, sections 3 and 4). Real company mailboxes must not be connected during the project, and everything runs on the development machine ([decision 002](002-runtime-and-database.md)). For real use, people must be able to write to the agent from their own mailbox, which a mail server on the development machine does not allow.

## Mailbox

| Option                         | Assessment                                                                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GreenMail 2.1.15 in Docker** | **Chosen** for development and the tests. A real SMTP and IMAP server, with no account, but only reachable from this machine. Tested: sending, reading, flags and IDLE notifications                                   |
| Mailpit                        | No IMAP, only POP3 and a web interface                                                                                                                                                                                 |
| **Gmail over IMAP**            | **Chosen** for real use, with an account dedicated to the agent. An app password needs 2-Step Verification. Google does not recommend app passwords, but they are the only way that does not need an OAuth application |
| Outlook.com over IMAP          | Microsoft retired password authentication for Outlook.com mail: OAuth is required                                                                                                                                      |
| Gmail API or Microsoft Graph   | An OAuth application to register, and code specific to one provider. A Google OAuth application in testing status gets refresh tokens that expire after 7 days                                                         |

## Gmail

- The agent has its own Gmail account: it handles and answers every email of its inbox, so a personal mailbox cannot be used.
- Since March 14, 2025, Google refuses the account password over IMAP and SMTP. An app password still works on a personal account with 2-Step Verification, and Google revokes it when the account password changes.
- Servers: `imap.gmail.com` on port 993 and `smtp.gmail.com` on port 587, both over TLS: from the start for the first, and with STARTTLS required before the password for the second. Port 465 works too, but some hosting companies, such as [Hetzner](https://docs.hetzner.com/cloud/servers/faq/), block it by default. IMAP access is always on in Gmail.
- Gmail closes an IMAP session after about 24 hours. The adapter opens the mailbox again 10 seconds after any closing. Tested with the network cut for 25 seconds: two attempts failed, and the third one reconnected. When nothing happens, `imapflow` breaks IDLE every 5 minutes with a NOOP, which also detects a dead connection.
- Gmail writes `Authentication-Results: mx.google.com; dkim=…; spf=…; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=…; dara=…`, checked on the emails received by the agent's account, so `EMAIL_TRUSTED_AUTHSERV_ID=mx.google.com` verifies the senders.
- A new Gmail account receives emails from `no-reply@google.com` and `no-reply@accounts.google.com`, recognized as automatic.
- Emails that Gmail puts in Spam are not in the inbox, so the agent does not read them.
- Gmail announces a new email over IDLE later than the local server: measured, the agent read two emails 34 and 43 seconds after Gmail received them, against about a second locally. The model then takes 2 to 4 minutes.
- Gmail keeps the Message-ID that the agent gives its answers, as found in its Sent folder, so a reply to an answer is attached to its conversation.

## Libraries

| Need                        | Options                                                                                                                | Choice                                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Watching the mailbox        | **`imapflow` 2.15** (MIT, updated 2026-12-23, TypeScript types, IDLE); `imap` and `imap-simple`, last released in 2022 | `imapflow`                                                                                                                                                                                                               |
| Reading an email            | **`postal-mime` 4.3** (MIT-0, no dependency); `mailparser`, in maintenance mode, whose author recommends `postal-mime` | `postal-mime`                                                                                                                                                                                                            |
| Sending answers             | **`nodemailer` 11.4** (MIT-0), the reference SMTP client for Node.js                                                   | `nodemailer`                                                                                                                                                                                                             |
| Removing the quoted history | **`email-reply-parser` 3.0** (MIT, no dependency); a hand-written rule                                                 | `email-reply-parser`. Tested on Gmail replies in French and English, an Outlook reply in French and a signature, and it left a line containing `10 > 8` untouched. Version 3.0.1 gives the same results as 2.3.9 on them |

## Verifying the sender

A test email carrying a forged `Authentication-Results: dmarc=pass` header arrived unchanged in the mailbox. So only the first such header of the email counts, the one the receiving server adds, when its `authserv-id` is the configured one (`EMAIL_TRUSTED_AUTHSERV_ID`), DMARC passed, and the checked domain is the domain of the `From` address. Any other such header is ignored (RFC 8601, sections 5 and 7).

This header alone is not enough. The receiving server copies in it what the sender chose, such as the address they send from: `smtp.mailfrom="x; dmarc=pass header.from=acme.example"@evil.example`, in quotes, was first read here as a result, and the sender verified. This attack is known as authentication results injection: a study of 2020 made it work at iCloud, Naver, Zoho, Tutanota and ProtonMail. It does not list Gmail, and whether Gmail would copy such an address could not be tested: it writes no result on an email that an account sends to itself. The options compared:

| Option                                                                | Result                                                                                                                                 |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Read the header strictly: quotes, comments and duplicates             | Stops the attacks known, but the only proof stays a text in which a stranger writes                                                    |
| Do the whole check again: SPF, DKIM and DMARC                         | SPF needs the address of the server that sent the email, which only the receiving server knows for certain                             |
| **Read the header strictly, and check the signature (DKIM) here too** | Two proofs that do not depend on each other. A stranger cannot make the signature of another domain, whatever is written in the header |

A header that can be understood in two ways verifies nobody. The signature must be the one of the `From` domain or of a parent domain, cover the subject and the whole text, and be valid when the receiving server got the email: Gmail signs for seven days, and an agent stopped for longer must not refuse its clients. Whatever end the signature gives, it must also be at most seven days old. A domain that says it only tries its signature (`t=y`) is not relied on, as RFC 6376 asks (section 3.6.1). The email must have one `From` address, the same one for the check and for the rest of the agent. A name with a comma and no quotes, such as `Dupont, Jean <jean@acme.example>`, breaks the rules but leaves no doubt on the address: it is accepted. The outcome of the check made at reception is kept with the email, since companies change their keys.

A valid signature is not enough either: the library that checks it and the one that reads the email must see the same text. They did not. A line without a colon, added among the headers of a signed email, was a part of the header above for `mailauth`, which did not check it, and the beginning of the text for `postal-mime`: a stranger who had one signed email of a client could add an order to it, and the sender was verified. With two subjects, `mailauth` checks the last one, as DKIM asks, and `postal-mime` reads the first one. The headers of such emails are refused: each line must be a field or its continuation, without a carriage return alone nor a space before the colon, and each field that the agent reads may come once, as in RFC 5322 (section 3.6). The options compared:

| Option                                                | Result                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Read the email with the same library that checks it   | `mailauth` reads no text and no attachment                                                         |
| Rewrite the headers in one form before both read them | Changes what was signed: some signatures cover the exact spaces of the headers                     |
| **Refuse the headers that could be read in two ways** | A few lines, without a guess on what was meant. Mail servers write headers that follow these rules |

Last, a signature covers the headers it lists, and many mail servers do not list all those that say how the text is read: its type, its encoding, its disposition. A stranger writes to a client, who answers with their text quoted below: the company signs both. The stranger then sends this answer to the agent with another type, so that the quoted text is read as if the client had written it. The options compared:

| Option                                                              | Result                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Require the type to be signed                                       | Refuses the clients whose mail server does not sign it, which the standard allows (RFC 6376, section 5.4.1)                                                                                                                                                                                                                                                                                                                                       |
| Read only the simple texts of such emails                           | Loses the text of most emails, which have several parts                                                                                                                                                                                                                                                                                                                                                                                           |
| **When one of them is not signed, compare it with the signed text** | Refuses the replaced ones (`unsigned-type.ts`): the parts must start with the separator given by the type, and the two forms of one text must be declared as such; a page must start with a tag and a plain text must not; a text cut by an encoding must say so; the alphabet must keep the ASCII characters, and give the accents of the text; the text must not be declared as a file. The emails that the usual mail clients write still pass |

A signature does not cover the blanks at the end of a line, nor how many follow each other, nor whether they are spaces or tabs (RFC 6376, section 3.4.4). A text with `format=flowed` joins its lines on these blanks, so adding some could mix a quoted text with the one of the client. So the signature is checked against, and the text read from, an email without the blanks that end its lines and with one space for the others (`unsigned-blanks.ts`), and the lines of its text are not joined. A part inside the email can still ask for it: its type and its blanks written as codes are in the signed text, where a stranger cannot add them.

An answer with an HTML version only shows what it quotes in `blockquote` elements. Each of their lines is now marked with `>`, as in a plain text, so it is left out like the rest of the history.

The agent also reads the people the email is for. When the signature covers them, one must be the mailbox of the agent, with or without a `+` part, and without its dots at Gmail, or an address of a project: otherwise the email was written to someone else, who could send it to the agent. So an address forwarded to the agent must be declared in the channels of its project, and an email with the agent in blind copy only, or in a copy list that the company does not sign, is not verified. The log tells which case it is. A field that the signature lists and the email does not have is signed as absent: an email that names nobody was not written to the agent.

The check runs in a process of its own, as an email of 25 MB of spaces keeps it busy for 9 seconds. Only the keys of the domain of the sender are asked, and for 5 seconds at most from the first question: anyone can sign with a domain whose DNS server never answers, and the next emails wait meanwhile. The email is checked again after 1 and 5 minutes, without keeping the others waiting. One larger than 25 MB is not, since only its beginning is kept: the team reads it. A signature covers every byte, so the one of an email larger than 25 MB is checked on the whole email, sent by the mailbox part after part to that process, without being kept in memory.

The signature is checked by [`mailauth`](https://github.com/postalsys/mailauth) 8.2.4 (MIT, updated on 2026-12-26), from the publisher of `postal-mime` and `imapflow`. Writing the check by hand would mean writing cryptography. It brings 34 other packages, none with a known vulnerability (`pnpm audit`). The versions up to 8.2.3 accept a line break cut into a signed header (GHSA-w88m-fc5q-62jj): the rule on the lines above refuses it as well.

What it costs: a sender whose company does not sign with its own domain, or signs without the subject, is not verified, and their requests go through the team. So is an email whose sender has an address as a name without quotes, such as `client@x.example <form@site.example>`: the library finds no sender in it. When the type is not signed, neither is a text with an accent in an alphabet other than UTF-8 and the ones of Western Europe, nor one whose only `=` are at the end of its lines.

What it does not stop, for someone who holds a signed email of a client, within the life of its signature and seven days:

- they can send it to the agent when the client wrote it to someone else and the company does not sign the recipients. Outlook.com is an example. The text says what the client wrote, such as "Oui, annulez-la" to another person, and the agent takes it for a message to itself. Refusing these emails would refuse every client of these mail servers;
- they can send again an email that the client wrote to the agent. The agent recognizes it by its Message-ID when it already has it. When the company does not sign the Message-ID, they can change it, and the email is taken for a new one: the client then has the same request twice, or the same answer again;
- they can change the headers that the company does not sign. With the recipients, the email may be filed in another project, whose dedicated address they add. With `References` and `In-Reply-To`, it may join another conversation of the same company. With `Auto-Submitted` or `Precedence`, an automatic answer may pass for a real email. Its subject repeats the one of the email it answers, so a stranger could choose it: an email whose subject starts like the ones of these answers, such as `Automatic reply:`, is not verified, and the team reads it.

In all these cases, the text and the subject are the ones the client signed, the answer goes to the client only, and a change to a request waits for a review.

GreenMail checks no sender. For local tests, `EMAIL_TRUST_LOCAL_SENDERS=true` makes every sender verified, and the configuration refuses it when the mailbox is not on this machine.

## Automatic emails

Following RFC 3834, an email is neither handled nor answered when it has an `Auto-Submitted` header other than `no`, a `Precedence` of `bulk`, `junk` or `list`, a `List-*` header, an empty return path, a robot sender such as `mailer-daemon` or `no-reply`, also with a prefix like `billing-noreply`, or the agent's own address. It is still stored, and the log says so. The agent's answers carry `Auto-Submitted: auto-replied`, `In-Reply-To` and `References`. Their subject keeps `Re:` and adds the request reference, such as `Re: Portal error [REQ-0004]`, so mail clients and people follow the thread. RFC 3834 suggests `Auto:` for automatic answers, but these answers continue a conversation.

## Behavior

- At the first start, the unread emails are read. Then the agent reads every email that arrived after the last one it read, read or not, and every email still unread, then each new email about a second after it arrives. `imapflow` starts IDLE after 15 seconds of inactivity by default, and measured, a new email was then noticed after 13 seconds. The delay is set to 1 second, which its documentation allows when commands follow each other without pause.
- The last email read is found by its IMAP UID, kept in the `mailbox_cursors` table with the UIDVALIDITY of the mailbox, not by the `\Seen` flag. In Gmail, a person who opens an email marks it as read, and with `\Seen` alone the agent would never handle it. A new UIDVALIDITY means the UIDs were renumbered: the agent then reads the unread emails again, like at the first start.
- Each email is stored before it is marked as read and before the cursor moves past it, so a read email is never lost. One that cannot be stored now, such as while the database is down, stays unread and is read again. A repeated delivery is handled once, thanks to its unique Message-ID.
- Contact forms and some mail clients write an address as the name of the sender, without quotes, such as `client@x.example <form@site.example>`. `postal-mime` gives no address then, to protect from a forged sender. The address between the brackets is taken, as in RFC 5322 (section 3.4), only when the header holds nothing else that could be read as another sender; the check of the signature refuses such a sender, who is then never verified.
- The domain of an address is kept in its DNS form (`domainToASCII` of Node.js), so a domain written with invisible characters, which leads to the same mailbox, is checked and its answers are counted like the real one. An email that names two senders, or whose address cannot be written to, is refused: each server could check a different one.
- A reply is attached to its conversation through `References`, or through the message named by `In-Reply-To` when a mail client keeps only that header.
- The model reads the new part of the email. The whole text, the headers and the description of the attachments are kept with the message.

## Emails made to block the agent

Anyone can write to the agent, and the libraries that read an email can be slowed down on purpose: 100 KB of blank lines kept `email-reply-parser` 2.3.9, whose time grew with the square of the number of lines, busy for 90 seconds, during which the server answered nobody. `postal-mime` had the same kind of weakness (GHSA-q8wm-54mj-r36p). The options compared:

| Option                                                                           | Result                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Update the libraries: `email-reply-parser` 3.0.1, `postal-mime` 4.3.0            | Corrects the weaknesses known: the 100 KB of blank lines take 0.2 second. Says nothing of the next one                                                                                                                                              |
| Clean the text first, such as joining blank lines                                | Only covers the slow texts already known, and changes what the person wrote                                                                                                                                                                         |
| A thread of its own for each email, stopped after a time limit                   | Covers the slow emails, but not surely those that fill the memory: Node.js says that stopping only the thread that exceeds its memory [is not fully reliable](https://github.com/nodejs/node/issues/47224), and the whole server could stop with it |
| **A process of its own for each email, stopped after a time limit, and updates** | Covers both, known or not, with Node.js alone (`node:child_process`), for about 100 ms per email                                                                                                                                                    |

The process gets the email and none of the settings of the server, which hold its secrets. When the texts it builds take more than 128 MB, it stops, and the server goes on. The bytes of the email and of its files are not in that count: the size read of an email bounds them. When it cannot start, such as when the server has too many files open, the email stays unread and is read again a minute later. The process hands over the email first, then the text without the quoted history, so an email whose history takes more than 2 seconds to find, or stops the process, is still handled, with its whole text, and the log says so.

An email is read up to 25 MB, asked for as a partial fetch (RFC 9051, section 6.4.5), and one at a time. One byte more is asked for, to know that an email was cut: some servers, such as Exchange on site by default, only estimate the size they announce. Measured with emails of 25 MB, the server and the process that reads took 528 MB together in the worst case found, an email made of parts inside each other, under the 1 GB of the container of the server: two at once could exceed it. A log of 25 MB joined as text, and a file of 25 MB, are read in less than a second. One case goes past the 128 MB: a log written in the email itself, next to an HTML text, with at least one character such as “€”, which makes Node.js keep two bytes for each character. It was read at 15 MB and refused at 24 MB. The emails waiting after a restart are not read again: what the agent needs of them was stored at reception, and is loaded when their turn comes. They wait again while the database is down.

## Emails that cannot be read

An email without a sender that can be used, too slow or too heavy to read, or with too many parts inside each other, was left unread in the mailbox and read again each time another one arrived. Nobody was told, and one that a person had already opened was lost. The options compared:

| Option                                                                             | Result                                                                                                                                                          |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leave it unread, and write it in the log                                           | Nobody reads the log each day, and the email is read again forever                                                                                              |
| Move it to a folder of the mailbox                                                 | The team works in the web interface, not in the mailbox                                                                                                         |
| **File it as a request that waits for a review, and mark the email as read, once** | **Chosen.** The team sees it with the others, with the reason `UNREADABLE`, and its sender, subject and date as the email gives them, to find it in the mailbox |

Its sender is not known, so it gets no answer and no right, and the model never sees it. A failure of the server itself, such as too many files open, is not one of the email: it stays unread and is read again a minute later. When the system stops the process that reads, such as for lack of memory, the email is tried three times.

Three details no longer make an email unreadable. A date that does not exist is replaced by the time the receiving server got the email. A null character in a text, which PostgreSQL refuses, is replaced by the mark of an unknown character. An identifier with a control character, or longer than 998 bytes, the longest line of an email (RFC 5322, section 2.1.1), is replaced by its SHA-256 hash, since PostgreSQL could not store or index it.

What a sender passes on (`TR:`, `Fwd:`), with a comment or not, is often the request itself: it is kept, after the comment if there is one, under a line that says someone else wrote it, and each of its lines is marked with `>`. The classifier reads it as well: 8 such emails without a comment got the right type with `gpt-6-sol`, on 2026-12-28. The agent is told never to change a request because of these lines. In any other email, the history that Outlook writes is left out from its first field, when the sender, the date and the subject follow each other.

## Consequences

- Checked with the real model and the agent's Gmail account: an email from a registered contact, verified by DMARC, was added to the open request about the same problem, the answer arrived in the sender's Gmail thread, and the reply "Où en êtes-vous ?" in that thread was added to the same request.
- Checked with the real model on the local mail server: an email became a request of the right project with its attachment, the answer arrived in the sender's mailbox in the same thread, a follow-up with only `In-Reply-To` was added to the same request, and an out-of-office reply was kept without being answered.
- `pnpm db:up` starts the mail server with the database, and the tests use a separate mailbox that they empty.
- Attachments are described but their content is not stored yet.

## Revision: the mailbox given in the web interface (December 2026)

An administrator can give the mailbox in the web interface ([decision 008](008-web-interface.md#revision-the-channels-plugged-in-from-the-pages-december-2026)). Three kinds of provider were compared:

| Provider               | Assessment                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Gmail                  | **Offered**, with an app password. Its servers and `mx.google.com` are set by KIRA. A sign-in with a Google button would need the scope `https://mail.google.com/`, which Google calls restricted: a verification of the app and possibly a security assessment every year                                                                 |
| Any other mail server  | **Offered**, over TLS on ports 993 and 587 only. The name its server writes in `Authentication-Results` is not known, so no sender is verified and each request waits for the team. A server with a private address is allowed, since an institution may run its own: only an administrator can name it, and its certificate must be valid |
| Microsoft 365, Outlook | **Not yet.** Exchange Online no longer accepts a password over IMAP, and asks for OAuth                                                                                                                                                                                                                                                    |

At its first connection, KIRA answers the unread emails. A mailbox that was already in use may hold many: the test counts them, and the mailbox is only saved when there is none or when the administrator agrees.

## Sources

- [Microsoft, deprecation of Basic authentication in Exchange Online](https://learn.microsoft.com/en-us/exchange/clients-and-mobile-in-exchange-online/deprecation-of-basic-authentication-exchange-online), [Google, restricted scopes](https://support.google.com/cloud/answer/13464325)

- [GreenMail](https://greenmail-mail-test.github.io/greenmail/) and its [Docker image](https://hub.docker.com/r/greenmail/standalone)
- [Mailpit documentation](https://mailpit.axllent.org/docs/)
- [Google app passwords](https://support.google.com/mail/answer/185833) and [Gmail with other email clients](https://support.google.com/mail/answer/7126229)
- [Gmail IMAP and SMTP](https://developers.google.com/workspace/gmail/imap/imap-smtp): servers, ports and session lifetime
- [Transition from less secure apps to OAuth](https://knowledge.workspace.google.com/admin/sync/transition-from-less-secure-apps-to-oauth) and [refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)
- [RFC 9051, IMAP4rev2](https://www.rfc-editor.org/rfc/rfc9051.html): UIDs and UIDVALIDITY
- [Outlook.com and Basic authentication](https://support.microsoft.com/en-us/office/f4202ebf-89c6-4a8a-bec3-3d60cf7deaef)
- [Child processes of Node.js](https://nodejs.org/api/child_process.html#child_processforkmodulepath-args-options), with `fork`, and [worker threads](https://nodejs.org/api/worker_threads.html), with `resourceLimits`, for the comparison
- [RFC 6376, DKIM signatures](https://www.rfc-editor.org/rfc/rfc6376), and [RFC 3676](https://www.rfc-editor.org/rfc/rfc3676) for `format=flowed`
- [Fields signed by Outlook.com](https://osix-site.statichost.page/blog/security/20240330/dkim-verifying-mail-integrity.html), as shown in a personal blog of 2024: Microsoft publishes no list for it
- J. Chen, V. Paxson and J. Jiang, [Composition Kills: A Case Study of Email Sender Authentication](https://www.usenix.org/conference/usenixsecurity20/presentation/chen-jianjun), USENIX Security 2020, section 4.3
- [`imapflow`](https://imapflow.com/docs/), [`postal-mime`](https://github.com/postalsys/postal-mime), [`nodemailer`](https://nodemailer.com/), [`email-reply-parser`](https://github.com/crisp-oss/email-reply-parser)
- [RFC 3834, Recommendations for Automatic Responses to Electronic Mail](https://www.rfc-editor.org/rfc/rfc3834.html)
- [RFC 8601, Message Header Field for Indicating Message Authentication Status](https://www.rfc-editor.org/rfc/rfc8601.html)
