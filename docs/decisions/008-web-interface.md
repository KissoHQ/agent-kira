# 008 — Web interface of the team

- Status: accepted
- Date: 2026-10-29

## Context

The brief asks for a simple web interface to consult the requests (category, project, author, status, priority, source, history, related messages), to search them, and to check that the automatic decisions of the agent are right, with a human validation when the agent is unsure (brief, section 6, P1). The interface shows every request and the full text of the messages, so only members of the team may use it, and the history must tell which person validated or changed a request.

## Where the interface runs

| Option                                                                        | Assessment                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Custom routes of the Mastra server                                            | One process, but the pages would share the server of the agent, its API and Mastra Studio, which has no authentication (decision 003), and their configuration                                                                                                                                                                                                                                                     |
| A React single-page application with a JSON API                               | A build step, a client bundle and an API to protect, for a few pages of tables and forms                                                                                                                                                                                                                                                                                                                           |
| A full-stack framework, such as Next.js                                       | Dozens of dependencies, and its own server and build to maintain                                                                                                                                                                                                                                                                                                                                                   |
| **A separate `apps/web` package, with Hono and pages rendered on the server** | **Chosen.** Hono 4.13.14 is already installed with Mastra, at the same version. Its `html` templates escape every value (tested with `<script>` and quotes), so the text of senders cannot run in a page. The pages work without JavaScript: one short script of the site only updates the list as a person types or chooses a filter. Node.js runs the TypeScript directly: no build step. The agent is untouched |

The interface reads and changes the data through the business core only. Only `@hono/node-server` 2.1.5, the official Node.js adapter of Hono, is added.

## Who may sign in

| Option                                               | Assessment                                                                                                                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One shared password (HTTP Basic authentication)      | The history could not name who validated a request, there is no sign-out, and the password must be shared                                                                        |
| Sign-in with Slack or Google (OpenID Connect)        | The best for a company, but each company would register an application with its provider before anyone signs in, and a local install has no public HTTPS address to come back to |
| **A personal account and a session in the database** | **Chosen.** Each action is recorded with the person who made it, a session can be ended, and nothing outside the project is needed                                               |

An account belongs to a contact (`staff_accounts`), so the history names the person. The first administrator, the invitations and the forgotten passwords go through [links sent by email](#links-sent-by-email); without a mailbox to send them, accounts are created with `pnpm staff:add`, which reads the password without showing it, never from the command line. Following the OWASP cheat sheets:

- Passwords have at least 15 characters (NIST SP 800-63B, for a password used alone). They are stored as Argon2id hashes with the minimum OWASP parameters (19 MiB, 2 passes, 1 lane), computed by Node.js itself (`crypto.argon2`, added in Node.js 24.7). No dependency is added.
- An unknown email and a wrong password get the same answer, in the same time, so the answer does not tell which emails have an account.
- After 5 failures for an email, signing in with it is refused for 15 minutes, except from the browsers that already signed in to this account (see below).
- A session is a 256-bit random token (OWASP asks for at least 64 bits of entropy) in a cookie that is `HttpOnly`, `Secure` and `SameSite=Lax`. Only its SHA-256 hash is stored, so a copy of the database does not give access. A session ends after 8 hours, the upper bound OWASP gives for a full-day office application, or when the person signs out. The application role cannot delete rows, so signing out marks the session as revoked.
- A disabled account cannot sign in, and its open sessions stop working.
- The last administrator cannot be disabled or become a member, from the pages or with `pnpm staff:add`: nobody could manage the accounts any more.

### A stranger who fails on purpose

A limit for each account stops guessing, but anyone who knows the email of an administrator could fail 5 times every 15 minutes and keep them out.

| Option                                                                  | Assessment                                                                                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Count by account and network address together                           | A stranger with many addresses gets as many attempts as they want: OWASP asks to count by account                                                      |
| A CAPTCHA after a few failures                                          | An outside service that sees the team sign in, and OWASP calls it a complement only                                                                    |
| Remember a known browser with a signed cookie                           | One more secret to create, keep and replace                                                                                                            |
| **Remember a known browser with a cookie checked against its sessions** | **Chosen.** The protocol of the OWASP device cookies, without a new secret or table: the database already keeps each session for a month after its end |

A browser that signs in keeps the hash of its session token for 30 days, in a cookie of its own (`__Host-device`, `HttpOnly`, `Secure`). It opens nothing: it only shows that this browser signed in to this account. Such a browser has 5 attempts of its own in 15 minutes, whatever strangers do, even from its network address, and all the known browsers of an account sign in at most 30 times in 15 minutes. A new password forgets them, since one may be the browser of someone who knew the old one. A disabled account has no known browser; when it is enabled again, its browsers are known again, until a new password. All the other browsers share the 5 attempts of the account. The password that a signed-in person gives again to confirm an action is counted apart too, so strangers cannot stop them from acting.

During such an attack, a person who signs in from a new browser, from one unused for 30 days, or for the first time after a new password, still waits. A browser remembers the last account that signed in only: on a shared computer, the others wait too.

Browsers keep `Secure` cookies over HTTPS. Over plain HTTP, Chrome and Firefox keep them on `localhost` only, and Safari never does (MDN): checked with Chrome 155 on `http://127.0.0.1`. Locally, the interface is therefore used with Chrome or Firefox. It listens on this machine only by default, and must only be opened to the network behind HTTPS.

### Links sent by email

- Added: 2026-12-28

The first version needed a terminal on the server to create the first administrator, and to replace the forgotten password of the only one. A person who uses the interface cannot be asked that.

The interface is public, so who may create the first administrator had to be decided:

| Option                                                     | Assessment                                                                                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| The first person who opens the page                        | Any stranger could be faster than the team, and read every request                                                                    |
| Anyone, after confirming their email                       | A confirmed email proves who owns a mailbox, not that they belong to the team                                                         |
| An installation code, typed in the page                    | Safe, but one more secret to pass on, and it does nothing for a forgotten password                                                    |
| **A link sent to the one address set at the installation** | **Chosen.** Nothing to copy: `WEB_ADMIN_EMAIL` names the person, the link proves it is them, and the same links serve the other cases |

The next members are invited by an administrator, by email, and choose their own password: nobody else ever knows it. The links follow the OWASP Forgot Password Cheat Sheet and NIST SP 800-63B-4:

- A link holds 256 random bits, of which only the hash is stored. It works once, for one hour, or 24 hours for an invitation, the most NIST allows for a code sent by email. Opening it changes nothing, since mail services open the links they receive: only the form uses it.
- It stops working when the account is disabled, or when its email or its password changes. A link for the first administrator stops working once there is one, and an invitation once the administrator who sent it no longer manages the team or has a new password, or once its email is the one of a member or a contact. It then never works again, whatever changes next. All this is checked again when the link is used.
- The page answers the same for every address, before the email leaves, so neither the answer nor its time tells who has an account.
- One address has at most 3 open links of a kind, one network address asks for 8 at most in an hour, and at most 200 links for a forgotten password leave in a day: each one used sends a second email, a Gmail mailbox sends 500 a day, and the rest is kept for the invitations. These limits never stop anyone from signing in, and the links already sent keep working. A stranger with several network addresses can still use up the 200 links: until the next day, an administrator gives the new passwords.
- The links start with `WEB_PUBLIC_ORIGIN`, never with an address read from the request, and must be in HTTPS. The pages send `Referrer-Policy: no-referrer`, and the interface never writes the token to its logs. A reverse proxy that logs addresses would: the README tells how to exclude them.
- After a new password, every session ends, an email tells the person, and they sign in as usual.

The mailbox has its own settings, `WEB_SMTP_*`. With those of the agent (`EMAIL_*`), KIRA would also have read and answered this mailbox, and the web interface would have held the password of the messages of the clients. An email is given up after 20 seconds, and what happens next depends on what is certain:

- The server did not get the whole email, or refused it: nothing left. The email is tried once more when the server could not be reached or asked to wait, then its link is withdrawn.
- The connection was lost, or the server stayed silent, once it got the whole email: it may have taken it. It is not sent again, and its link keeps working. For an invitation, the administrator is told that it is not confirmed.

A banner tells the administrators that no email leaves. Before sending a link or an invitation, KIRA also signs in to the mail server, at most once a minute: when this fails, everyone who asks for one is told, whatever their email. A failure found only while sending, such as a refused `WEB_SMTP_FROM`, shows in the banner and the logs but not on the public page, or it would reveal who has an account. An administrator can still create an account with a first password.

These emails carry `Auto-Submitted: auto-generated` (RFC 3834). One that reaches the mailbox of the agent, such as through a forwarded address, is therefore neither given to the model nor shown in a request.

An administrator who changes the email of an account chooses who can recover it: the page says so, and the old address is told. The new address is not confirmed first.

The emails leave over TLS only: from the start on port 465, and with STARTTLS required on the others. They are sent with Nodemailer, which the server already uses.

## Protection of the pages

- **Forged requests (CSRF):** a form is accepted only when the `Origin` or `Sec-Fetch-Site` header shows that it comes from the interface itself (Hono `csrf` middleware), on top of the `SameSite=Lax` cookie.
- **Content Security Policy:** only the script and stylesheet served by the interface itself: no inline script or style, no resource from another site, and no framing of the pages. The script may only fetch pages of the interface. The other OWASP secure headers are set by Hono's `secureHeaders`.
- **Caching:** the pages are sent with `Cache-Control: no-store`, since they show private data.
- **Inputs:** filters and forms are validated with the same Zod schemas as the business core. An unknown value is refused.

## What the interface offers

- The list of requests, a page of 50 at a time, with a search and filters by project, status, type, source and review. As in the search box of a website, the results follow what is typed, a quarter of a second after the last key, and each filter applies as soon as it is chosen: only the results are replaced, so the search field keeps what is being typed. Without JavaScript, a button applies them.
- The search finds each word typed in the reference, title, summary, description or requester, even as a part of a word, whatever its accents and case: "paie" finds "Paiement", "echec" finds "échec", and "0013" finds REQ-0013. It also finds French words in other forms, such as "factures" for "facture". The requests whose words match best come first, then the titles closest to the search.
- The review queue, oldest first, with the reasons of each review.
- The page of a request: its fields, the requester and their organization, the confidence of the agent, the other requests about the same problem, the messages with their attachments and the answers of the agent, and the full history, with the person behind each human action. The messages are shown 50 at a time, the latest first, since a flood can gather thousands of them in one request.
- The actions on a request, each recorded in the history as done by the signed-in person: save its status, type, priority and project with one form, which also takes it out of the review queue, say that it is a duplicate of another request or that it is not one, and move a message filed in the wrong request. The status of a confirmed duplicate is changed on its original.
- A page can stay open for a long time. Only the fields the person changed are saved, and a message received meanwhile does not refuse them: the page tells that there is something new, and the request stays in the review queue if it was there. The action is refused when a colleague acted on the request since, or when it could close it or take it out of the queue with something nobody saw. The page then shows the request as it is now, with the choices of the person kept in the form.
- One line in the list for a problem that several people reported, with their number. The confirmed duplicates are found by a search, or from the page of the original.
- At the end of the review queue, two buttons that close the requests that only gather messages beyond a limit ([decision 007](007-duplicates-and-reliability.md#messages-given-to-the-model)), up to 1000 at once: those of the senders whose address is proved and who wrote too much, and all the others, with a warning. Those that changed since the page was opened stay.

Members of the team see every request: the access rule of decision 003 protects the requests from senders, not from the team.

To show the answers of the agent, which are stored in the conversation, a request lists the answers sent to its own messages, through `in_reply_to`. Slack answers now record it too, like emails already did.

## Revision: the channels plugged in from the pages (December 2026)

Slack, the mailbox and the widget were set with environment variables only. The company that uses KIRA has administrators, not always someone who opens a terminal or the panel of the server: a revoked password stopped a channel until such a person came.

| Question                                | Options compared                                                                                                                                            | Chosen                                                                                                                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the keys are kept                 | A file shared by the two programs, which the copies of the database miss; a secret manager, one more service to run; or the database, in clear or encrypted | **The database, encrypted** with AES-256-GCM of Node.js. The key is derived (HKDF) from one secret of the installation, `SETTINGS_SECRET`: a stolen copy of the database gives no access |
| What a flaw in the interface could read | Everything; or nothing it does not need                                                                                                                     | **It writes the keys of the channels and has no right to read them back**, by the rights of its database role. It reads only the password of the mailbox it sends from                   |
| How the server takes new keys           | Close and open each channel while it runs, with a message perhaps in between; or stop and start again                                                       | **The stop of an update**, already tested: the work in progress ends, what is left is taken up again. The widget, which has no connection to keep, changes while it runs                 |
| What happens to a wrong key             | Save it and show the error; or try it first                                                                                                                 | **Try it first**: the one in use stays until another works                                                                                                                               |
| When both places set a channel          | The environment wins, so the page seems to do nothing; or the page wins                                                                                     | **The page wins**, unplugging included. The sites of the widget are added together                                                                                                       |

- Each change that gives an access asks the password of the administrator again, and is written to the logs, without the keys. A key is never shown again, but the one of the widget, once, when it is created.
- The encrypted keys are tied to what goes with them, such as the mail server: changed in the database, they no longer open, so a password is not sent to another server.
- The tests of the keys go to `slack.com`, to Google, or to the mail server that the administrator names, on ports 993 and 465 only, and the page tells no more than "refused" or "does not answer as expected".
- The first mailbox that sends the links is still given by the installation: nobody can sign in before the first link.

## Consequences

- One more process to start, `pnpm web`, next to the agent server.
- The sign-in limit is kept in memory: a restart clears it, and it tracks at most 10,000 emails, dropping the oldest that is not locked. It is enough for one process. Several processes would need a shared store.
- Slack answers sent before this change are not tied to their message, and are not shown on the request page.
- The workspace tests now run one package after the other, since the server and the interface share the test database.

## Sources

- [Hono `html` helper](https://hono.dev/docs/helpers/html), [CSRF middleware](https://hono.dev/docs/middleware/builtin/csrf), [Secure Headers middleware](https://hono.dev/docs/middleware/builtin/secure-headers), [Cookie helper](https://hono.dev/docs/helpers/cookie)
- [Node.js 26 `crypto.argon2`](https://nodejs.org/docs/latest-v26.x/api/crypto.html#cryptoargon2algorithm-parameters-callback)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html), [Slow Down Online Guessing Attacks with Device Cookies](https://owasp.org/www-community/Slow_Down_Online_Guessing_Attacks_with_Device_Cookies), [Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html), [Cross-Site Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [NIST SP 800-38D, GCM](https://csrc.nist.gov/pubs/sp/800/38/d/final), [RFC 5869, HKDF](https://www.rfc-editor.org/rfc/rfc5869), [OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html), [PostgreSQL 18, column privileges](https://www.postgresql.org/docs/18/sql-grant.html)
- [NIST SP 800-63B-4, section 3.1.1.2, password length](https://pages.nist.gov/800-63-4/sp800-63b.html), [section 4.2, account recovery](https://pages.nist.gov/800-63-4/sp800-63b/events/)
- [MDN, Using HTTP cookies: `Secure` and localhost](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)
