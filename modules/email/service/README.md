# modules/email/service

`@devresponse/voice-email-service` (W2-EMAIL): the email channel with an organization's contacts. Its mailboxes receive mail from contacts and send to them; each mail and thread is emitted as an event the unified inbox projects, and the inbox's replies by email go out through it. Mail bodies, HTML, attachments and the posted mail itself live in object storage (`adapterFor('storage')`); the database keeps headers, the first 280 characters, the text to search and the keys.

Staff notices (the chat's and appointments' staff email, the voicemail email, credential notices, billing alerts) don't go through this module: they are mail to the organization's own team and still use `withFailover('email', mailer => mailer.send(…))` directly.

## What's here

| Path | What |
| --- | --- |
| `src/send.ts` | `EmailService.send` (contracts `domains/email.ts`) and `EmailService.sendUnrecorded`, wired as `domain(services, 'email')`, and the job `email.send` |
| `src/inbound.ts` | The webhook `POST /hooks/email/{routeToken}`: mail in, bounces and complaints |
| `src/mailboxes.ts` | Mailboxes: add, change, delete or disable; the mailbox a new mail goes from |
| `src/threads.ts` | Threads and mails as the API shows them; a mail's text |
| `src/routes.ts` | `/v1/email/mailboxes`, `/v1/email/threads`, `/v1/email/threads/{id}/messages`, `/v1/email/messages/{id}` with `/body` and `/attachments/{attachment_id}/file` (a signed link valid 5 minutes, always a download, under the file's own name; nothing checks the file for malware), and the webhook |
| `src/consumers.ts`, `src/contacts.ts` | `email_contacts` on `core.contact.*`, `email_inbox_replies` on `inbox.reply.requested.v1` |
| `src/jobs.ts` | `email.send`, and `email.retention`, nightly at 04:17 UTC |
| `src/events.ts` | The events in `email.outbox` |
| `src/storage.ts` | Object keys (`orgs/{org}/email/{message}/…`): write to the active store, read and delete in every store that may hold them |
| `src/text.ts` | Addresses, subjects, Message-IDs and References, previews, the text of HTML |
| `src/cross-module.ts` | The one read outside `email` and `core`: the organization's transcript retention in `calls.org_settings`, as the calls module |
| `src/env.ts`, `src/runtime.ts` | `EMAIL_INBOUND_SECRET`, `EMAIL_SENDING_DOMAINS`; tests set their own with `setEmailRuntime` |
| `src/scope.ts` | The tables the module reads and `scoped()`, which runs a query as the email module |
| `db/migrations/20261229000500_email_baseline.sql` | The `email` schema (in the repository's `db/migrations/`) |

## Sending

`EmailService.send(tx, { to, subject, bodyText, threadId?, replyId?, contactId?, sentBy?, source? })` runs as the email module inside the caller's transaction:

1. A `replyId` already written answers the mail it wrote: an inbox reply goes out once.
2. On a `threadId`, the mail goes from the thread's mailbox to its counterpart (`to` may be empty), with the thread's subject after `Re: ` when the subject is empty, In-Reply-To the counterpart's latest mail (else the thread's latest) and References that one's References then its Message-ID, the first and the latest 19 kept. Without one, a new thread from the organization's mailbox that sends: enabled, sending on, verified ones first, the oldest first. No such mailbox is a `conflict`.
3. The Message-ID is `<eml_…@mailbox-domain>`. The text goes to storage, the row is `queued`, `email.message.queued.v1` and `email.thread.updated.v1` are emitted, and `email.send` is queued in the same transaction.

The job `email.send` (stately, keyed by the mail, 6 retries from a minute to an hour) checks the organization's suppression list for every recipient, then sends through `withFailover('email')`:

- From the mailbox itself when it is verified (its domain is in `EMAIL_SENDING_DOMAINS`); otherwise from the adapter's own sender with Reply-To the mailbox, so answers still reach it.
- With Message-ID, In-Reply-To and References. Resend and SES write their own Message-ID, so the vendor's ID (the Mailer's new `MailReceipt`) is kept as `provider_message_id`. Replies naming `<that-id@…>`, SES's form, thread too; Resend's Message-ID isn't made from its ID, so replies to its mail thread by sender and subject (packages/adapters/email-resend QUESTIONS.md Q4).
- Billing (contracts `BillingLimits`): an answer the AI wrote in a thread holds 2 AI credits before the send and is charged with it; any other mail is recorded free, up to 200 a day. One that may not go is `failed` with `allowance_used`, `fair_use` or `suspended`. Mail received is recorded free too.
- Sent: `sent`, the adapter and its ID. A suppressed address, a mailbox that no longer sends or a lost text: `failed` with the reason, without a send. A vendor's refusal (`invalid_request`, `not_found`) fails at once; another failure is retried, and fails on the last attempt. Each end is `email.message.updated.v1`.

`EmailService.sendUnrecorded(orgId, { to, subject, text, tag, idempotencyKey })` sends one mail at once, from the same mailbox and past the same suppressions, and keeps nothing of it: no thread, no text, no event. It is for words nobody on the team may read, such as a one-time link (contracts Q280).

## Receiving

The receiving mail service posts each mail to the mailbox's `inbound_url` as JSON, with `Authorization: Bearer <EMAIL_INBOUND_SECRET>` (compared in constant time; no secret set refuses every post):

```json
{ "from": "Ana Silva <ana@example.com>", "to": ["hello@mail.example.com"], "cc": [], "reply_to": null,
  "subject": "Re: Your visit", "message_id": "<…>", "in_reply_to": "<…>", "references": "<…> <…>",
  "text": "…", "html": "…", "spam": false,
  "attachments": [{ "name": "x.pdf", "type": "application/pdf", "content": "<base64>", "content_id": null, "inline": false }] }
```

`to` and `cc` take a list or a header's text. Without `text`, the text is read from `html`. Up to 100 attachments and 36 MB a post. Answers 200 with `{ status: 'stored' | 'duplicate' | 'ignored', message_id, thread_id }`; 401 without the secret, 404 for a route token no mailbox has, 422 for a body that isn't a mail.

The objects are stored first, then the rows. The mail joins the thread whose mail it names in In-Reply-To or References (nearest first), by Message-ID or by the vendor ID a Message-ID was made from; else the latest thread with the same sender and subject (without Re:/Fwd: prefixes) in the last 60 days; else a new thread. The thread takes the contact core gives the sender's address. A repeated Message-ID (or, without one, the same post) is answered as `duplicate` and its objects are deleted. A mailbox that is disabled or doesn't receive answers `ignored`.

Bounces and complaints go to the same URL:

```json
{ "type": "bounce", "recipients": ["ana@example.com"], "message_id": "<…>", "provider_message_id": "…", "permanent": true }
```

A permanent bounce and every complaint put the addresses on `email.suppressions` (reason `bounce` or `complaint`). The mail it is about is marked `bounced` (a complaint or a temporary bounce keeps its status) with the reason in `error`, and emitted.

## Events

| Event | Aggregate | When |
| --- | --- | --- |
| `email.thread.updated.v1` | thread | A thread is made, gets a mail, or its contact changes |
| `email.message.received.v1` | message | A mail came in |
| `email.message.queued.v1` | message | A mail was written to be sent |
| `email.message.updated.v1` | message | Sent, failed, bounced or complained about |
| `email.message.deleted.v1` | message | Retention deleted it |
| `email.reply.failed.v1` | inbox_reply | An inbox reply could not be written as a mail (no mailbox that sends, an address that isn't one); payload `reply_id`, `conversation_id`, `code`, `message` |

Message events carry `message_id, thread_id, mailbox_id, contact_id, counterpart, identities, direction ('incoming' | 'outgoing'), from, from_name, to, to_all, cc, subject, preview, message_id_header, has_attachments, status, error, reply_id, sent_by_kind, sent_by_id, status_at, occurred_at, version`.

## Consumers

- `email_contacts` (`core.contact.created/updated/merged/deleted.v1`): every thread naming the contact, or whose counterpart is one of its addresses, gets the contact core gives the counterpart now; a contact the caller named that core doesn't link to the address is kept while it exists and follows merges.
- `email_inbox_replies` (`inbox.reply.requested.v1` with `channel = 'email'`): sends through `EmailService` with the `reply_id`, on `source_thread_id` when `source_module` is `email`. A thread that is gone: a new thread to `to`. A reply it can't write: `email.reply.failed.v1`.

## Retention

`email.retention` runs at 04:17 UTC. Each organization's mail older than its transcript retention (`calls.org_settings.transcript_retention_days`, read as the calls module) or 1 year goes, 200 at a time: its objects in every store first (a store that keeps one keeps the row for the next night), then its rows, each emitted as `email.message.deleted.v1`; a thread left empty is deleted, the others' counts follow.

## Tests

`bun test modules/email/service` with `DATABASE_URL` set (the database is built per file by `useTestDatabase`). The mailers (SES, Postmark), the stores (R2, S3) and failover are the contracts' fakes.
