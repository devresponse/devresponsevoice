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

## Testing

`bun test packages/safety-net` and `node toolchain/testing/src/run-node.ts packages/safety-net`. `test/function.test.ts` loads `function/safety-net.js` in a sandbox with only `exports` and `Twilio`, and drives every mode, a missing number and an unreadable map through the fake runtime and Sync.
