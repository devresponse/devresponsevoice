# Runbook: text messages

## A text received isn't in the thread list

Look for these log lines, by the webhook's `event_id`:

- `sms.received_not_ours`: no organization has the number it was sent to, or the account that signed the webhook doesn't hold the number. Check `core.phone_numbers.credential_id` for the number against the account it is in at the carrier.
- `sms.received_from_no_number`: the sender has no phone number (a short code or a name). Such texts aren't kept.
- `call_setup.sms_not_wired`: the server runs without the sms module. Check that `@devresponse/voice-sms-service` is in `apps/server/package.json` and that compose wires `sms`.

A carrier that sends the same webhook twice is fine: the line `sms.received` says `repeat: true`.

## A text wasn't sent

Read the text with `GET /v1/sms/threads/{id}/messages`: its `status` and `error_code` say why.

| `error_code` | Meaning | What to do |
| --- | --- | --- |
| `opted_out` | The number replied STOP to this business number | Nothing: it must text START or UNSTOP first |
| `no_sender` | The organization has no number to text from | Give it a number |
| `carrier_unavailable` | The carrier or account that holds the number couldn't be used for 4 hours | Check the credential (`/v1/credentials`) and the carrier's health |
| `allowance` | The organization has no AI credits left for the text, or its account is suspended | The runbook of `modules/billing/service` |
| `carrier_error` | The carrier refused the text, or failed after the last try | The log line `sms.send_failed` gives the kind of failure |
| `unknown_outcome` | A run died after it asked the carrier; the text may have gone | Check with the carrier before sending again |
| `carrier_failed`, `carrier_undelivered` | The carrier said so in its status | Usually a number that can't take texts |

A text `queued` waits for the job `sms.send` (`/v1/ops/jobs`). The line `sms.send_waits` says it waits for the carrier or account. A text never moves to another carrier or account.

## Texts go out without a status

`VOICE_PUBLIC_ORIGIN is not set, so texts go out without a status URL` in the log: set `VOICE_PUBLIC_ORIGIN` on every role that runs jobs and the API. Without it, segments are counted when the text is sent, but delivery is never known.

## A status is dropped

`sms.status_not_ours`: the status URL named no number, a number no organization holds, or a number held by another account. Texts sent before the status URL carried the number are counted by nobody.

## An opt-out didn't withdraw consent

`sms.consent_not_wired` (error): the consent service isn't wired. The STOP list still blocks texts from this business number, but consent is not recorded: wire consent, then record the withdrawal by hand from the text (it is kept in the thread).

## An inbox reply wasn't sent

- `sms.inbox_reply_no_thread`: the reply named no text thread of this organization.
- `sms.inbox_reply_empty`: the reply had no text.
- `sms.inbox_reply_failed`: the text failed at once; the line gives the reason, as above.

A reply asked for twice is sent once.

## Retention

`sms.retention` runs at 04:37 UTC and deletes texts older than the organization's transcript retention (`transcript_retention_days`), or 1 year. Its line `sms retention done` counts organizations and texts. Threads stay.
