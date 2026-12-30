# Runbook: calls messages and caller verification

## Callers' callbacks come out `not_arranged`

takeMessage answers `not_arranged` when the task service failed to make the callback task. Each one logs the error line "a callback a caller asked for could not be arranged; the message was kept", with `orgId`, `messageId`, `callId` and the error. The message is in `GET /v1/messages` with its number to call back, so staff can call by hand. Fix the task service from the error; nothing here retries the callback on its own.

## A message is missing from `/v1/messages`

The list merges three tables: `calls.callback_requests` (messages taken on calls), `calls.voicemails` with `source` `safety_net`, and the chat module's `chat.handoff_requests`. Look in the one its source names, as the platform. A voicemail the agent took on a call (`source` `agent`) is not listed here. The nightly purge deletes them after the organization's transcript retention.

## Callers can't get a texted code (`unavailable`)

The tool answers `unavailable` when the cap of codes per contact was reached (5 in 24 hours, `calls.verification_codes`), when the organization's limits refuse a text, or when the sms module can't send it: the organization's number isn't in `core.phone_numbers`, its carrier isn't coded, its credential was removed or can't be read, or the send failed (`sms.send_failed`; see modules/sms/service/runbook.md). A failed send logs the warning "a verification code could not be texted; the caller was told to use another way", with `orgId`, `callId` and `carrier`. Texts never move to another carrier or account: fix the carrier or the organization's own account. Callers can still use the keypad PIN or leave a message.

Code texts go through the sms module, which counts their segments and gives them a status URL; see modules/sms/service/runbook.md for `VOICE_PUBLIC_ORIGIN`.

## A caller's PIN is locked

After 5 wrong entries in a row, over all calls, the PIN is locked (`calls.contact_pins.locked_at`). Only staff setting a new PIN (`PUT /v1/contacts/{id}/pin`) unlock it; time doesn't. The digits are never stored, only a slow hash.

## Staff say they got no email about a voicemail

Each voicemail the safety net recorded and imported is a `calls.voicemails` row with `source` `safety_net`, and has its own job `calls.voicemail_email` (`/v1/ops/jobs`). Its log line `voicemail email` gives the outcome: `sent`, `no_recipients` (with the error line "no call readers to tell that a call left something waiting": nobody has the call-reader role in the kit), or `no_message` (the voicemail was deleted since). A failed send retries with backoff. No voicemail at all means the import hasn't run: see the safety net's runbook. The email after a call is the appointments module's (`appointments.staff_email`).

## The nightly purge

`calls.messages_retention` runs at 03:27 UTC. It deletes messages taken on calls, safety-net voicemails with no recording kept, and chat hand-offs, and clears the proof words of `confirm_subject`, older than each organization's transcript retention (`calls.org_settings.transcript_retention_days`, 1 calendar year by default). It is safe to run again.

## A code of another system didn't arrive

`GET /v1/code-messages/{id}` (or the row in `calls.code_messages`) gives its `status` and `reason`. Nothing here is sent again: the asking system sends a new one.

- `no_sender`: the organization has no number of its own that can text or call, or, for an email, no mailbox that sends. Give it one.
- `suppressed`: an earlier email to this address came back or was reported as unwanted.
- `carrier_unavailable`: the carrier or its account can't be used, or, for a call, the server has no `VOICE_PUBLIC_ORIGIN`.
- `carrier_error`, `undelivered`, `call_failed`: the carrier refused or lost it; the log line `code_message.call_failed` or the sms module's `sms.send_failed` has the carrier's error code.
- `not_heard`: the call was answered and nobody pressed 1, as when a voicemail answers.
- `unknown_outcome`: the runner stopped while sending, so it may have gone out.
- An email in `sending`: the mail provider didn't take it, and `calls.code_message_email` tries again for about five hours; then it is `carrier_error`. Check the `email` dependency (`/v1/ops/vendors`).
- Stuck in `queued`: the job `calls.code_message_send` or `calls.code_message_email` isn't running (`/v1/ops/jobs`).
- A burst of 429s: 5 texts and calls to one number or 500 of the organization in 24 hours; for emails, 10 to one address or 2,000.

A webhook that names a message it doesn't belong to logs `code_message.webhook_not_ours` and does nothing.
