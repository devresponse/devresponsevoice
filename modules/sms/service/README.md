# modules/sms/service

`@devresponse/voice-sms-service` (W2-SMS): text messages on an organization's numbers. Texts received and sent are kept in `sms.*` as threads (one per business number and other number) and messages. Call setup checks the carriers' webhook signatures and passes the `sms` events here; every other module sends a text through the contracts' `SmsService`.

## What's here

| Path | What |
| --- | --- |
| `src/service.ts` | `PostgresSmsService`, the contracts' `SmsService`: `canSend`, `send` and `carrierEvent` |
| `src/inbound.ts` | A carrier's `sms` webhook: a text received (kept, opt-out and opt-in words), and a text's status (moved forward, segments counted) |
| `src/deliver.ts` | Sending a text that is already a row: at once for a verification code, else the `sms.send` job |
| `src/sender.ts` | The number a text goes from, the carrier and account that hold it, and its status URL |
| `src/threads.ts` | Threads: found or made, and their contact from `core.contact_identities`, phone first, merges followed |
| `src/words.ts` | The opt-out words (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ARRET, ARRÊT) and opt-in words (START, UNSTOP) |
| `src/events.ts` | The events written to `sms.outbox` |
| `src/contacts.ts`, `src/consumers.ts` | The consumers `sms_contacts` (core's contact events) and `sms_inbox_replies` (the inbox's reply requests) |
| `src/replies.ts` | An inbox reply on a text thread, sent once per reply ID |
| `src/routes.ts`, `src/threads-api.ts` | `GET /v1/sms/threads` and `GET /v1/sms/threads/{id}/messages` (`voice.calls.read`) |
| `src/retention.ts`, `src/cross-module.ts` | The nightly purge of texts past the organization's transcript retention, read from `calls.org_settings` |
| `src/jobs.ts` | `sms.send` and `sms.retention` (04:37 UTC) |
| `src/deps.ts`, `src/scope.ts` | What the module reads from other packages; `scoped()` runs a query as the sms module |
| `db/migrations/20261229000400_sms_baseline.sql` | The `sms` schema (in the repository's `db/migrations/`) |

## Sending a text

`send(tx, { to, body, kind, from?, replyId?, contactId?, sentBy?, source? })` runs as the sms module inside the caller's transaction:

1. The number: `from` when given (one of the organization's numbers), else the number of the thread with `to` that wrote last, else the first number not released, those that can text first. None: `failed`/`no_sender`, nothing kept.
2. The thread is found or made, and a row `queued` is kept, with `purpose` = `kind`. A verification code's digits are stored as `•`. `sms.message.queued.v1` is emitted.
3. A number on this business number's STOP list: the row is `failed`/`opted_out` at once.
4. `verification` is sent at once, in the caller's transaction (below). `reply` and `notice` send the job `sms.send` in the same transaction, so the text and its job are kept together or not at all.

An inbox reply (`replyId`) is sent once: asked again, `send` answers with the text it made.

### Verification codes go at once

Caller verification must know at the time whether the code went, and the code itself is never stored, so a job couldn't send it later. `send` asks the carrier inside the caller's transaction and answers `sent` or `failed` with the reason. If the caller then rolls back, the row is gone with it.

### The `sms.send` job

1. In its own transaction: a row found `sending` (an earlier run died after it claimed it) becomes `failed`/`unknown_outcome`, so a text is never sent twice. A number now on the STOP list: `failed`/`opted_out`. The carrier or account can't be used: the job tries again; after the last try `failed`/`carrier_unavailable`. No credits left for its estimated segments: `failed`/`allowance`. Otherwise they are held and the row becomes `sending`.
2. The carrier is asked outside any transaction.
3. Sent: `sent`, with the carrier's ID and segments (estimated until it counts them), which are charged. A failure gives the held credits back; one worth trying again (down, slow, rate limited) puts the row back to `queued` and the job tries again, up to 8 times over about 4 hours; any other: `failed`/`carrier_error`.

Every status change emits `sms.message.updated.v1`.

### Which carrier and account

A text goes through the carrier that holds the number (`core.phone_numbers.carrier`), bound to the credential of the account that holds it (`credential_id`, read with `byId`). It never moves to another carrier or account. The status URL is `{VOICE_PUBLIC_ORIGIN}/hooks/{carrier}/{routeToken}/sms?number={from}`; without an origin texts go with no status URL, and a warning is logged once.

## Carrier webhooks

Call setup verifies the signature and passes `sms.received` and `sms.status` to `carrierEvent`. Each is applied in the organization of the business number it names, and only when the webhook's credential is the account that holds that number.

- A text received is kept in its thread (`received`), once per carrier message ID, and its segments are charged, also when no credits are left. A sender with no E.164 number is dropped.
- A text that is only an opt-out word puts the number on the business number's STOP list (`sms.opt_outs`), marks the thread `opted_out_at`, and records the withdrawal of consent to texts, for every purpose, through the consent service, in the same transaction.
- START or UNSTOP takes the number off the STOP list. It does not give consent back: consent is given another way (11.3).
- A status moves a text forward only (`sent` → `delivered`, `undelivered` or `failed`), and what it cost is corrected to the segments the carrier settled. A text that `failed` costs nothing; an `undelivered` one stays charged, as the carrier charges it.

No log line carries a body or a number.

## Events

| Event | When |
| --- | --- |
| `sms.thread.updated.v1` | A thread made, its contact changed, or it opted out or in |
| `sms.message.received.v1` | A text received |
| `sms.message.queued.v1` | A text kept to send |
| `sms.message.updated.v1` | A text's status, segments or error changed |
| `sms.message.deleted.v1` | A text purged by retention |

A message event carries the message and thread IDs, contact, `direction` (`incoming`/`outgoing`), `from`, `to`, a 280-character `preview`, `status`, `error_code`, `segments`, `purpose`, `sent_by`, `reply_id` (the inbox reply it answers), `occurred_at`, `status_at` and `version`.

## Consumers

- `sms_contacts` on `core.contact.created/updated/merged/deleted.v1`: every thread that names the contact or has one of its numbers takes the contact core gives the number now.
- `sms_inbox_replies` on `inbox.reply.requested.v1` with `channel` `sms`: the reply is sent on the thread `source_thread_id`, from its number to its other number, by its staff author.

## Other modules

- Billing (contracts `BillingLimits`, `src/credits.ts`): `holdUse` or `checkUse` before a text, `countUse` after and at each correction, `releaseUse` for one that didn't go. A text through the organization's own carrier account costs no credits. A claim code of AlloPages (source module `code_messages`) is free and never refused.
- Consent (contracts `ConsentService.record`): an opt-out word.
- Credentials (contracts `CredentialResolver.byId`) and the adapter lookup: the carrier.
- Calls (`cross-module.ts`, a nested `inModule('calls')`): the transcript retention.

## Tests

`bun test modules/sms/service` with `DATABASE_URL` set. They use the contracts' fakes for the carriers (Twilio and Telnyx), credentials, limits and consent.
