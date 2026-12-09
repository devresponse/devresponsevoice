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

A number the map doesn't give hears the English text, then the French one. **Yuri approves or rewords them.**

## Q2. Which voices

9.1 gives languages, not voices. Reading: Amazon Polly's standard voices through Twilio's `<Say>`: `Polly.Joanna` (`en-US`) and `Polly.Chantal` (`fr-CA`), which every Twilio account has without setup. Phase 0 or the drill confirms they sound right.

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
