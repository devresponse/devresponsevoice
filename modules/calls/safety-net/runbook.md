# Runbook: safety net

## What callers hear

See README.md, "What the Function does". The texts are in `function/safety-net.js` (`TEXTS`), in English and French, with no organization name.

## The safety net took calls

Twilio sends a call to the safety net only when every origination address of the trunk failed (Voice or every engine is down), or when call setup passed it on because the organization is out of minutes or suspended (IN-7). Check Voice's own health first (W1-OPS's probes).

Every pass of the import logs, per organization, `safety net took calls` (an error, which pages) with the count, or `safety net took calls the limits passed on` (a warning, for the digest) when call setup had refused the caller for the organization's limits just before. Neither names the caller.

## A voicemail didn't reach staff

1. `select v.id, v.org_id, v.carrier_call_id, m.id as message_id, v.recording_key from calls.voicemails v left join calls.callback_requests m on m.voicemail_id = v.id where v.source = 'safety_net' and v.carrier_call_id = '<CallSid>';` as the calls platform role (`voice_calls_platform`). A row with a `message_id` is imported: look at the organization's messages and W1-APPT's voicemail email job.
2. No row: look in the account's Sync list (`events`) for a `recording` item of that call. One there means the import fails on it: its error lines (`safety-net voicemail import failed`) say why; it is tried every minute.
3. `safety-net voicemail for a number Voice does not hold, left at Twilio`: the dialled number isn't among the numbers that Twilio account holds in `core.phone_numbers` (an item naming another account's number counts the same, QUESTIONS.md Q13). It is an error the first time and a warning on later passes. The recording and its item stay at Twilio. Listen to it there, pass it on by hand, then delete the item and the recording.
4. Nothing in the list: Twilio's recording status callback failed (the account's debugger shows it). Ten minutes after the call, the import finds the recording from the call item and imports it (`safety-net voicemail imported without its list item`). If the call item is gone too, find the recording in the Twilio console by its call.

## Voicemail recordings

Stored at `orgs/{org}/voicemails/{vm}/recording.mp3` and deleted nightly (03:37 UTC) after the organization's `calls.org_settings.recording_retention_days` (90 by default) from every store that may hold them. `voicemail purge left recordings a store could not delete` means a store failed: the key stays and the next night tries again. The message stays.

Staff play one from its message: `GET /v1/messages/{id}/recording` redirects to a signed URL valid 5 minutes. It answers 404 for a message the agent took on a call, and for a voicemail whose recording is purged or missing. `a voicemail names a recording that is in no store` (with the voicemail's ID) means `recording_key` names an object no store holds: check the stores for the key, and whether the storage binding switched without copying it.

## Checking the Function by hand

In the Twilio console of the account, under Functions and Assets, the service holds one protected Function, `/safety-net`. Its environment names the Sync service, the map (`numbers`) and the list (`events`). In Sync, the map has one item per number of the account, keyed by its E.164: `{ "mode", "backup", "language" }`. A number missing from it still gets the bilingual message and a voicemail.

## The safety net isn't deployed in an account

`select credential_id, url, function_hash, deployed_at, map_checked_at from calls.safety_net_accounts;` as the calls platform role. A row with no `deployed_at`, or no row for an account in use, means `safety_net.deploy` hasn't succeeded there: look for it in `GET /v1/ops/jobs` (dead letters name the step that failed, such as a refused key or a failed build). Retry it by ID once the cause is fixed. The keys used are the account's own (`credentials.byId`); a key without Serverless or Sync rights fails with `auth`.

## The map is stale

The `safety_net_map` dead man's switch pages when the oldest account's map is more than 10 minutes old, or when the map sync hasn't reported for 5 minutes (the runner or its jobs are down). `map_checked_at` older than a few minutes means the map sync can't confirm that account's map; its error lines name the account (`safety-net map sync failed for an account`). The Function keeps answering from the last map it has. A number missing from it gets the bilingual voicemail, which is safe. To force every item to be written again, set `map_rewritten_at` to null for that account.

## A trunk doesn't point at the safety net

The map sync points every trunk of an account whose `core.trunks.disaster_recovery_url` differs from the account's URL, each minute. If the carrier refuses the patch, the error line names the account; the trunk keeps its old URL until it works.

## Twilio refuses the build

`safety_net.deploy` fails at `createBuild` or the build ends `failed` when Twilio no longer offers the runtime or a dependency version in `FUNCTION_BUILD` (`src/accounts.ts`: `node22`, `twilio`, `@twilio/runtime-handler`). The account keeps its last deployment, so calls are still answered. Check Twilio's Functions runtime and dependency notes for the current runtime and versions, change `FUNCTION_BUILD` in a pull request (the Function itself requires nothing, so only these change), and let the change redeploy every account. A refused runtime does not change `function_hash`; force the redeploy by setting `function_hash` to null.

## Redeploying

A new build of Voice whose Function code changed redeploys every account on its own within a minute (the hash in `function_hash` differs). To force it, set `function_hash` to null for the account.

## The monthly drill (design 16, "Safety net")

On staging, stop every engine origination and the edge, then:

1. Call a number whose organization has `forward` and a backup number: the backup number rings and shows the caller's number.
2. Call a number whose organization has no backup number: leave a voicemail. Once Voice is back, it appears as a message (`source` `voicemail`) and the readers get its email.
3. Call a number of an organization that is out of minutes, with Voice running: it goes to the safety net too.
