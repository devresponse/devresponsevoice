# modules/calls/safety-net

`@devresponse/voice-safety-net` (W1-SAFE; design 9.1 "Safety net", IN-10, 7.1): the carrier safety net. When Voice can't answer a call (its service, database or every engine is down) or the organization is out of minutes or suspended, Twilio requests the trunk's disaster recovery URL. That URL is a Twilio Function in the same Twilio account, which forwards the call to the organization's backup number, plays a short message, or plays it and records a voicemail, with Voice completely down. Voicemails become messages once Voice is back.

Twilio-specific by design (root QUESTIONS.md Q6; `workspace-layout.json`): the only package outside the adapters that calls Twilio itself. Telnyx's equivalent (per-number forwarding on failure) comes with W3-TX (contracts Q8).

## What's here

| Path | What |
| --- | --- |
| `function/safety-net.js` | The Function, uploaded to Twilio Functions as is: one self-contained file with nothing but the runtime's `Twilio` global and `context.getTwilioClient()` |
| `src/function.ts` | Its source and SHA-256, its path (`/safety-net`) and the Sync names it reads (`numbers`, `events`) |
| `src/map.ts` | The map item (`{ mode, backup, language }`) and `mapItemFor(org)`, from `calls.org_settings.safety_net_mode`, `backup_number` and `core.orgs.locale` (briefs Q25) |
| `src/list.ts` | The list items the Function writes: one per call it takes, one per recording that completes (briefs Q26, Q27) |
| `src/twilio.ts` | The Twilio APIs the jobs call (Serverless, Sync), with `fetch` through one injectable function |
| `src/accounts.ts` | `accountsInUse`, `deployAccount` (the Sync service, map and list; the protected Function; build and deployment, only when the code's hash changed) and `pointTrunks` |
| `src/map-sync.ts`, `src/pass.ts` | The map sync: each account's map from the database, only changed items written, everything rewritten daily; one pass over every account |
| `src/import.ts` | The import: each recording item becomes a `calls.voicemails` row (source `safety_net`), a stored recording and one message (`recordVoicemail`), once, and `calls.voicemail.received.v1`; the count of calls taken (the operator's lines); the check for a recording whose item never came |
| `src/purge.ts` | The nightly purge of voicemail recordings past the organization's recording retention, in every store that may hold them |
| `src/routes.ts` | `GET /v1/messages/{id}/recording`: a voicemail's recording, as a redirect to a signed URL valid 5 minutes from the store that holds it, or the URL as JSON when asked (contracts Q266; api-kit `answerSignedUrl`) |
| `src/jobs.ts` | `safety_net.map_sync` and `safety_net.import` (every minute), `safety_net.deploy` (per account), `safety_net.purge` (03:37 UTC) |
| `test/fake-twilio-api.ts` | The fake Twilio REST APIs: deploys run there, and the deployed Function runs from its uploaded source |
| `test/fake-twilio.ts` | The fake Functions runtime and Sync: loads the Function file as Twilio does, on Bun and Node 24 |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## What the Function does

It reads the dialled number (`To`) in its account's Sync map:

| Map entry | The caller hears |
| --- | --- |
| `forward` | The backup number rings for 30 seconds, showing the caller's number (the dialled number when the caller's is withheld or isn't E.164). Busy, no answer or a failure continues as `voicemail`. A backup number that is itself in the map is never dialled: `voicemail` instead |
| `voicemail` | The message in the organization's language, a voicemail of at most 2 minutes, a goodbye |
| `message` | The message, then it hangs up |
| none, or the map can't be read | The message in English then in French, then a voicemail |

Each call adds a `call` item to the account's Sync list; each recording that completes adds a `recording` item from Twilio's recording status callback, with the recording's SID and length and no URL. The Function never logs.

## Where it runs

One protected Functions service with its own Sync service in each Twilio account that holds Voice's trunks or numbers: the operator's (`env:twilio`) and each organization's own (briefs Q24). The jobs find the accounts from `core.trunks` and `core.phone_numbers` at carrier `twilio`, read each account's keys with `credentials.byId`, deploy, and point every trunk of the account at its URL with `ensureTrunk({ name, disasterRecoveryUrl })` and `core.trunks.disaster_recovery_url`, the only core column this package writes (`setTrunkDisasterRecoveryUrl`, below).

## Voicemails

Each minute the import reads every account's list. A recording becomes a voicemail of the organization that holds the dialled number: a `calls.voicemails` row of source `safety_net` (unique per carrier call), the recording at `orgs/{org}/voicemails/{vm}/recording.mp3` in the active store, and one message through `MessageService.recordVoicemail` (with `message.created` and the staff email), called in the transaction that locks the row. The message is the `calls.callback_requests` row with the message's ID; the import sets its `voicemail_id`, and a voicemail some callback request names is imported. The same transaction emits `calls.voicemail.received.v1`. Only then are the recording and the item deleted at Twilio. Every step can run again after a crash without a second message. The operator's lines (fixed messages in `ALERTS`): an error per organization with the count of calls the safety net took, and a warning when the organization's limits passed them on. No line holds a caller's number.

## Modules and tables

Everything runs in the calls module (`inModule(tx, 'calls')`, schema-qualified names), reading core:

- Calls tables: `calls.safety_net_accounts` (one row per Twilio account, platform), `calls.voicemails` (rows of source `safety_net`), `calls.callback_requests` (the message naming a voicemail), `calls.org_settings` (`safety_net_mode`, `backup_number`, `recording_retention_days`), `calls.calls` (the calls call setup refused for limits).
- Core, read: `core.trunks`, `core.phone_numbers`, `core.orgs` (locale), `core.contact_identities` (the caller's contact).
- Core, written (one cross-module call): `setTrunkDisasterRecoveryUrl` (`src/accounts.ts`) updates `core.trunks.disaster_recovery_url` in a nested `inModule(tx, 'core')`.
- Ops: the `safety_net_map` switch goes to `ops.dead_mans_switches` through `reportDeadMansSwitch` (packages/db), which calls `ops.report_switch` as the ops module.
- Event: `calls.voicemail.received.v1` (aggregate `voicemail`; payload `voicemail_id`, `source`, `callback_request_id`, `phone_number_id`, `contact_id`, `from_number`, `received_at`, `duration_seconds`, `has_recording`).

## Measures (13.4)

- `voice.inbound.calls` (contracts `METRICS.INBOUND_CALLS`): the import counts each call the safety net took once, as `answered_by` `safety_net`, or `safety_net_limits` when call setup had passed it on for the organization's limits. Calls for numbers the account doesn't hold aren't counted.
- The `safety_net_map` dead man's switch: each map sync pass reports the age of the oldest account's `map_checked_at` (from `created_at` for an account never confirmed), by the database's clock. W1-OPS pages past 10 minutes, or with no report for 5.

## Wiring

Nothing to construct: the jobs read `db`, `adapters`, `now`, `logger` and `domain(services, 'credentials')` (and, for the import, `'messages'`) from `jobServices(job)`, and the route reads `db`, `adapters` and `logger` from `services(c)`. The server discovers `src/routes.ts` itself. No environment variables.

## Testing

`bun test modules/calls/safety-net` and `node toolchain/testing/src/run-node.ts modules/calls/safety-net`, with `DATABASE_URL` (packages/db README, "Testing"). `test/function.test.ts` loads `function/safety-net.js` in a sandbox with only `exports` and `Twilio`, and drives every mode, a missing number and an unreadable map through the fake runtime and Sync.

`test/import.test.ts` imports two organizations' voicemails from one account's list (each only in its own rows, messages and keys), checks the event, runs the import again and after failures (one message each), counts calls, finds a recording whose item never came, purges, and follows one voicemail from the deployed Function to the message.

`test/routes.test.ts` plays a voicemail from either store, answers 404 for a message with no voicemail, a purged or missing recording and another organization's voicemail, and checks who may play one.

`test/deploy.test.ts` deploys into two accounts of the fake cloud, points their trunks, pushes and changes the maps, then calls each deployed Function from its uploaded source with nothing of Voice running.
