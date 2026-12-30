# modules/calls/messages

`@devresponse/voice-calls-messages` (W1-APPT; design 7.5, 10.3 to 10.5): messages and caller verification, in the calls module's schema. It implements the contracts' `MessageService` and `CallerVerification`, the voicemail email, the nightly purge of messages and proof words, the one-time codes of systems outside Voice (contracts Q280), and the routes `/v1/messages`, `/v1/contacts/{id}/pin` and `/v1/code-messages`. The agent tools takeMessage, verifyCaller and submitKeypad call these services.

## What's here

| Path | What |
| --- | --- |
| `src/messages.ts` | `PostgresMessageService`: takeMessage writes `calls.callback_requests`, makes the callback through `tasks.createCallback` in a savepoint, and emits `calls.callback.requested.v1` and the public `message.created`; recordVoicemail writes the safety net's voicemail as a `calls.voicemails` row (`source` `safety_net`), emits `calls.voicemail.received.v1` and `message.created`, and queues its email (QUESTIONS.md Q19 of the appointments package); recordChatMessage writes the chat module's hand-off (contracts Q276); `get` reads any of the three |
| `src/rows.ts` | The three tables' rows as one message (`source` `call`, `voicemail` or `chat`) |
| `src/message-api.ts` | `GET /v1/messages` (the three sources merged, newest first; `status` and `urgent` filters) and `PATCH /v1/messages/{id}` (handled or new again; emits `calls.callback.handled.v1`, `calls.voicemail.handled.v1` or `chat.handoff.handled.v1`) |
| `src/chat-handoffs.ts` | The only code here that touches `chat.handoff_requests`, each function a nested `inModule(tx, 'chat', …)`; it emits `chat.handoff.requested.v1`, `chat.handoff.handled.v1` and (for each hand-off the retention purge deletes) `chat.handoff.deleted.v1` in the chat module's outbox, with the chat module's own payload (apps/server/test/chat-handoff-events.test.ts holds the two builders together) |
| `src/routes.ts` | The routes, including `PUT`, `DELETE /v1/contacts/{id}/pin` (Contacts group, `voice.outbound.manage`; 204, never the PIN) |
| `src/verification.ts` | `PostgresCallerVerification`: verifyCaller (`pin`, `text_code`, `confirm_subject`), submitKeypad, `state`; `setContactPin` and `removeContactPin`. Tables `calls.verifications`, `calls.verified_contacts`, `calls.verification_codes`, `calls.contact_pins`; the organization's number from `core.phone_numbers` |
| `src/secrets.ts` | The slow hash of PINs (scrypt) and the hash of texted codes |
| `src/code-messages.ts` | One-time codes for a system outside Voice, by text or by call, and one-time links by email: the routes' work, `PostgresCodeMessageService` (sending, a call's keys and status, a text's status and answer), the jobs that send (`calls.code_message_send`, and `calls.code_message_email` for emails) and the purge (`calls.code_messages_purge`, 03:31 UTC, after 30 days). Table `calls.code_messages` |
| `src/consumers.ts` | `calls_code_texts`: the sms module's events, for a code text's status and a NO or STOP |
| `src/voicemail-email.ts`, `src/jobs.ts` | The email for each safety-net voicemail (`calls.voicemail_email`) and the nightly purge (`calls.messages_retention`, 03:27 UTC) |
| `src/retention.ts` | Messages, voicemails without a recording, chat hand-offs, and proof words go with the organization's transcripts (`calls.org_settings.transcript_retention_days`, 1 calendar year by default) |
| `src/db.ts` | `scoped` (runs as the calls module) and `callsDb` |
| `src/deps.ts` | The other packages' services this one reads, resolved from `Services` when a method runs |

The tables are the calls module's (`db/migrations/20261229000200_calls_baseline.sql`). The staff email after a call is the appointments module's: it consumes `calls.callback.requested.v1` and reads and writes `calls.staff_notices` through its own nested calls.

## Wiring

```ts
import { createMessageService, createVerificationService } from '@devresponse/voice-calls-messages';

services.domains.messages = createMessageService(services, {
  // Optional: the error tracker. Failures are logged as error lines either way.
  onCallbackFailure: (error, report) => {},
});
services.domains.verification = createVerificationService(services, {
  numberGuard: referenceNumberGuard, // until W2-RULES's guard; required
});
```

Routes, jobs and the runbook are found by the server's discovery (`src/routes.ts`, `src/jobs.ts`, `runbook.md`).

`services.domains.codeMessages = createCodeMessageService(services)` wires the code messages; it needs `VOICE_PUBLIC_ORIGIN` for calls, whose webhooks come back to it.

## One-time codes for another system

A system outside Voice (AlloPages, when somebody asks to manage a business's page) makes its own code, checks what is typed back itself, and uses Voice only to reach the number: `POST /v1/code-messages` with its own `reference`, the `channel` (`text` or `call`), the number, the code and the words. Its caller needs `voice.outbound.manage` in the organization whose number is used.

- **Text**: the words as given, which must hold the code. Sent once through the sms module as a `verification` text. A NO or STOP that comes back from the number is the message's `reply`.
- **Call**: the words say who is calling and must not hold the code. Voice adds "press 1 to hear the code, 9 if this is not for you" in the call's language and says the code, digit by digit and twice, only after 1. So a voicemail never gets it, and the call ends `failed`, `not_heard`. After 9 the code is never said, and `reply` is `no`.
- **Email**: `channel` `email` with an address, a `subject` and the whole plain text with the asking system's one-time link, and no code. It goes from the organization's mailbox that sends (`/v1/email/mailboxes`) through `EmailService.sendUnrecorded`, which keeps nothing of it, so nobody on the team can open the link. A provider that is away is tried again for about five hours, never past `expires_in` (up to 7 days). The person answers on the asking system's page, so there is no `reply`.
- The same `reference` never sends twice; a text or call that may have reached the carrier is never repeated (`unknown_outcome`).
- The asking system reads what became of them with `GET /v1/code-messages?updated_since=`. An answer never holds the code or the words, which are sealed in the row and wiped once they can't be needed.
- Refused before sending: numbers outside North America or restricted, the do-not-call list, opted-out numbers for texts, 5 texts and calls to one number and 500 of one organization in 24 hours, and 10 emails to one address and 2,000 of one organization (`CODE_MESSAGES`).

## Rules it keeps

- **Every query runs as the module that owns its table**: `calls.*` inside `scoped`, the chat hand-offs inside chat-handoffs.ts. No statement touches two modules' schemas, other than reading `core`.
- **A message is never lost to its callback** (contracts Q234). The message is written first; createCallback runs in the savepoint `messages_callback`, and any failure answers `not_arranged`, is logged as an error with the organization and the message, and goes to `onCallbackFailure`.
- **Verification** (contracts Q21, Q131, Q239). Attempts are per call; the PIN lock and the cap of texted codes count over all calls. A code goes out only from the organization's number on the call, through the sms module (`SmsService.send`, kind `verification`, sent at once in the call's transaction), which uses the carrier and account that hold the number and keeps the text with its digits masked; when the sms module can't send it the answer is `unavailable`, and nothing moves to another carrier or account. PINs and codes are kept only as hashes.
- **Safety-net voicemails.** recordVoicemail writes the `calls.voicemails` row; the safety net records its carrier fields and recording on that row by the ID returned, and writes none of its own. A voicemail whose recording is kept stays until the recording's own retention.

## Tests

`test/messages.test.ts` and `test/verification.test.ts` run the contracts' suites; `test/messages-api.test.ts` and `test/pin-api.test.ts` the routes; `test/code-messages.test.ts` the one-time codes; `test/events.test.ts` the module events; `test/isolation.test.ts` every table's row-level security; the rest the details. They need Postgres 18 (packages/db README, "Testing").
