# packages/safety-net

`@devresponse/voice-safety-net` (W1-SAFE; design 9.1 "Safety net", IN-10, 7.1): the carrier safety net. When Voice can't answer a call (its service, database or every engine is down) or the organization is out of minutes or suspended, Twilio requests the trunk's disaster recovery URL. That URL is a Twilio Function in the same Twilio account, which forwards the call to the organization's backup number, plays a short message, or plays it and records a voicemail, with Voice completely down. Voicemails become messages once Voice is back.

Twilio-specific by design (root QUESTIONS.md Q6; `workspace-layout.json`): the only package outside the adapters that calls Twilio itself. Telnyx's equivalent (per-number forwarding on failure) comes with W3-TX (contracts Q8).

## What's here

| Path | What |
| --- | --- |
| `function/safety-net.js` | The Function, uploaded to Twilio Functions as is: one self-contained file with nothing but the runtime's `Twilio` global and `context.getTwilioClient()` |
| `src/function.ts` | Its source and SHA-256, its path (`/safety-net`) and the Sync names it reads (`numbers`, `events`) |
| `src/map.ts` | The map item (`{ mode, backup, language }`) and `mapItemFor(org)`, from `orgs.safety_net_mode`, `backup_number` and `locale` (briefs Q25) |
| `src/list.ts` | The list items the Function writes: one per call it takes, one per recording that completes (briefs Q26, Q27) |
| `src/twilio.ts` | The Twilio APIs the jobs call (Serverless, Sync), with `fetch` through one injectable function |
| `src/accounts.ts` | `accountsInUse`, `deployAccount` (the Sync service, map and list; the protected Function; build and deployment, only when the code's hash changed) and `pointTrunks` |
| `src/map-sync.ts`, `src/pass.ts` | The map sync: each account's map from the database, only changed items written, everything rewritten daily; one pass over every account |
| `src/jobs.ts` | `safety_net.map_sync` (every minute) and `safety_net.deploy` (per account) |
| `migrations/` | `safety_net_accounts` (QUESTIONS.md Q6) |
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

One protected Functions service with its own Sync service in each Twilio account that holds Voice's trunks or numbers: the operator's (`env:twilio`) and each organization's own (briefs Q24). The jobs find the accounts from `trunks` and `phone_numbers` at carrier `twilio`, read each account's keys with `credentials.byId`, deploy, and point every trunk of the account at its URL with `ensureTrunk({ name, disasterRecoveryUrl })` and `trunks.disaster_recovery_url`, the only column of `trunks` this package writes.

## Wiring

Nothing to construct: the jobs read `db`, `adapters`, `now`, `logger` and `domain(services, 'credentials')` (and, for the import, `'messages'`) from `jobServices(job)`. No environment variables.

## Testing

`bun test packages/safety-net` and `node toolchain/testing/src/run-node.ts packages/safety-net`, with `DATABASE_URL` (packages/db README, "Testing"). `test/function.test.ts` loads `function/safety-net.js` in a sandbox with only `exports` and `Twilio`, and drives every mode, a missing number and an unreadable map through the fake runtime and Sync.

`test/deploy.test.ts` deploys into two accounts of the fake cloud, points their trunks, pushes and changes the maps, then calls each deployed Function from its uploaded source with nothing of Voice running.
