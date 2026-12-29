# Questions: W1-SAFE (safety net)

Questions the design, the brief and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. What callers hear (for Yuri's approval)

The brief has W1-SAFE draft the texts, without the organization's name, for Yuri to approve with the other fixed texts (contracts open items; review item 104).

Reading, as drafts in `function/safety-net.js` (`TEXTS`):

| | English | French |
| --- | --- | --- |
| `voicemail` | Sorry, we can't take your call right now. Please leave a message after the tone, and we'll call you back. | Désolé, nous ne pouvons pas prendre votre appel pour le moment. Laissez un message après le signal sonore et nous vous rappellerons. |
| `message` | Sorry, we can't take your call right now. Please call again later. Goodbye. | Désolé, nous ne pouvons pas prendre votre appel pour le moment. Veuillez rappeler plus tard. Au revoir. |
| goodbye after a voicemail | Thank you. Goodbye. | Merci. Au revoir. |

A number the map doesn't give hears the English text, then the French one.

**Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): approved as written, with the voices of Q2.

## Q2. Which voices

9.1 gives languages, not voices. Reading: Amazon Polly's standard voices through Twilio's `<Say>`: `Polly.Joanna` (`en-US`) and `Polly.Chantal` (`fr-CA`), which every Twilio account has without setup. Phase 0 or the drill confirms they sound right.

**Decided** (Yuri, 9 December 2026, item 5 of the open decisions after Wave 1): these voices.

## Q3. What a call item holds

The brief's call item holds the dialled number, the time, the mode used and the outcome. Briefs Q27's warning line needs to match a call to a refused `calls` row "from the same caller", so the item also holds the caller's number (null when withheld) and the call's SID. It stays in the organization's own Twilio account, like the recording items, and is deleted once read. `outcome` is what the Function did first (`forward`, `voicemail`, `message`, `fallback` for the bilingual voicemail), `mode` what the map gave (null when it gave nothing), and `reason` why (`mapped`, `not_in_map`, `map_unreadable`, `forward_loop`). Call items expire at Twilio after 14 days if Voice never reads them; recording items never expire.

## Q4. How the recording's item knows the numbers

Twilio's recording status callback names the call and the recording, not the dialled or calling number. Reading: the Function puts both in the callback URL it gives `<Record>` (`to`, `from`), which Twilio's signature covers. A status callback whose item can't be written answers an error, so Twilio's debugger shows it; the recording itself stays in the account (runbook).

## Q5. A map entry the Function can't use

Reading: an entry with an unknown mode, or `forward` without a valid backup number, counts as missing (the bilingual voicemail). Voice's own map sync never writes one (`mapItemFor`).

## Q6. The accounts table

The brief lets W1-SAFE add a platform table for each account's service, URL and Sync names. Reading: `safety_net_accounts` (`migrations/20261210030000_safety-net_accounts.sql`), keyed by the account's credential ID (`env:twilio` or a `credentials` ID): the Sync service, the Functions service, environment and Function SIDs, the domain and URL, the hash of the code deployed and when, the hash of each map item last pushed (E.164 to SHA-256, no settings), `map_checked_at` (13.4's dead man's switch) and `map_rewritten_at` (the daily rewrite). `voice_platform_table`. **The integrator adds it to SCHEMA.md.** A row stays when its account stops holding Voice's numbers; nothing reads it then.

## Q7. What Twilio builds the Function with

The Serverless build API takes a runtime and dependencies. The Function requires nothing, but `context.getTwilioClient()` and the `Twilio` global come from the runtime's `twilio` and `@twilio/runtime-handler` packages, which a build made through the API lists itself. Reading: `node22`, `twilio` 6.3.1 and `@twilio/runtime-handler` 2.1.2 (`FUNCTION_BUILD` in `src/accounts.ts`), pinned; changing them changes nothing in Voice's own dependencies. The service has `IncludeCredentials` on (so the Function gets its account's client) and `UiEditable` off. Phase 0's `disaster-recovery` check or the first staging drill confirms the build runs.

## Q8. How the map sync and the deployment run

Reading: `safety_net.map_sync` runs every minute (`exclusive`, no retries: the next minute is the retry). For each account it sends `safety_net.deploy` (`stately`, one per account by `singletonKey`, retried with backoff) when the account has no deployment or runs older code, points the account's trunks whose `disaster_recovery_url` differs, and pushes the map. `map_checked_at` moves only when every item of the account is confirmed; an item that fails keeps its old hash and is tried again the next minute. W1-OPS reads `map_checked_at` once its contracts exist (briefs Q25).

Scale: the daily rewrite writes every item of an account in one run (at most 300 s), one request per item. Sync limits writes per object (about 20 a second on a map, Twilio's Sync limits), so an account with more than about 3,000 numbers needs the rewrite spread over the day (a slice of the numbers each minute) instead. Wave 1's accounts are far below that.

## Q9. A recording item that can't be written

Twilio doesn't call a failed recording status callback again. Reading: the Function tries the list write 3 times before answering an error (which shows in the account's debugger). The import's reconciliation of recordings with no item comes with the import (PR 3) and its runbook entry.

## Q10. `safety_net_voicemails` beyond the spec

The spec gives the columns and `UNIQUE (carrier, carrier_call_id)`. Reading, in `migrations/20261210040000_safety-net_voicemails.sql`: `UNIQUE (org_id, id)` (as other organization tables), checks on `from_number` (E.164) and `duration_seconds` (0 or more), a partial index for the purge, and no foreign key on `phone_number_id` or `message_id`: a number may be released and a message may go with the organization's transcripts (appointments Q12), while the row stays the record that the voicemail was imported, so it is never imported again. `carrier_call_id` is the call's SID, or the recording's SID when the item has no call SID. The recording is stored as MP3 (`recording.mp3`, `audio/mpeg`), the format Twilio serves with `.mp3`. **The integrator brings SCHEMA.md up to date with these.** The same migration adds `safety_net_accounts.calls_counted_through` (Q11).

Since the module split: the rows are `calls.voicemails` rows of source `safety_net` (the calls baseline keeps `UNIQUE (carrier, carrier_call_id)` as a partial index, the E.164 and duration checks, and the purge's partial index). There is no `message_id`: the message is the `calls.callback_requests` row whose `voicemail_id` names the voicemail, set by the import; that link is the record that the voicemail was imported. The foreign keys on `phone_number_id` and the request's `voicemail_id` are `ON DELETE SET NULL`.

## Q11. Counting calls once, and a recording whose item never came

Briefs Q27 has the import count the call items after each pass, then delete them. Twilio doesn't repeat a failed recording status callback, so a voicemail whose item couldn't be written would be lost silently (Q9). Reading: call items are counted once, by list index (`calls_counted_through`), so the page and the digest line come at the first pass; a call item is deleted only once it is 10 minutes old (`RECONCILE_AFTER_MS`, past the 2-minute voicemail and Twilio's processing). Before deleting it, the import asks Twilio for the recordings of that call when the call didn't end in `message`, has no recording item waiting and no voicemail row; any it finds are imported like the others and logged as a warning (`ALERTS.lostItem`). A call for a number Voice doesn't hold that left a recording keeps its item, for the operator.

## Q12. A voicemail whose recording Twilio no longer has

Reading: the message is still made, with no recording (`recording_key` null), and a warning line says so: a voicemail is never dropped because its audio is gone (deleted by hand at Twilio, for example).

## Q13. Whose numbers an account's list may name

An organization that brings its own Twilio account controls that account's Sync list, and could write an item naming another organization's number. Reading: the import, the call count and the lost-recording check find a dialled number only among the numbers that account holds (`phone_numbers.carrier` `twilio` and `credential_id` the account's). An item naming any other number is treated as a number Voice doesn't hold: left at Twilio, with the operator's line.

## Q14. Repeated operator lines

An item left at Twilio (a number the account doesn't hold, an import that keeps failing) is seen again every minute, and W1-OPS pages on error lines. Reading: each item is reported as an error once, at the first pass that sees it, then as a warning; `safety_net_accounts.reported_through` holds the highest list index already reported (call and recording items share the list's index space).
