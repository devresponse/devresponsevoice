# packages/adapters/carrier-twilio

`@devresponse/voice-adapter-carrier-twilio` (W1-TW; design 7.1, 7.5, 9.1, 10.2, 11.3): Twilio, the live carrier (7.1), as the contracts' `Carrier`, registered under the ID `twilio` for `carrier` and `carrier.numbers`. Its `vendor` is `twilio`: it runs on an organization's own Twilio account when bound to it (7.5).

| Path | What |
| --- | --- |
| `src/index.ts` | The carrier, `createTwilioCarrier` and `twilioCarrierFactory` |
| `src/http.ts` | Twilio's REST APIs with plain `fetch`: Basic auth with the credential's API key, form requests, a time limit, failures read into `VendorError` |
| `src/signature.ts` | Twilio's webhook signature (HMAC-SHA1 over the URL and sorted form parameters), with `crypto.subtle` |
| `src/twiml.ts` | The TwiML the AMD reply sends |
| `test/fake-twilio.ts` | An HTTP-level fake of the parts of Twilio the adapter uses, built from Twilio's API reference |
| `test/driver.ts` | The carrier suite's driver over the fake, with the contracts' `FakeCredentialResolver` |
| `test/twilio.test.ts` | `carrierContract` against the fake, and the adapter's own tests (trunk changes idempotent at the request level) |
| `test/live.ts` | A read-only check against a real account, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Wiring

The integrator registers it in `apps/server` for both dependencies:

```ts
import { twilioCarrierFactory } from '@devresponse/voice-adapter-carrier-twilio';

const twilio = twilioCarrierFactory({ credentials }); // W1-CRED's CredentialResolver
createAdapterLookup({
  adapters: { carrier: { twilio }, 'carrier.numbers': { twilio } /* … */ },
  /* … */
});
```

It reads no environment variable itself: the operator's default comes from the resolver as `env:twilio` (`TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN`; 7.5). Without it, every call on the default fails as `auth`. Settings: `fetch` (default the global one), `timeoutMs` (15,000), `now` (the clock of `receivedAt`).

## What it does

- **Whose account** (contracts Q4, Q202). Bound to `{ orgId }`: `credentialFor(orgId, 'twilio')` on every call; an `OwnCarrierUnavailableError` passes through unchanged, so the organization's texts and calls wait for its own account. Bound to `{ credential }`: exactly that one, how work on a trunk, number or call reaches the account that holds it. Unbound: `byId('env:twilio')`. `check` uses the credential it's given, `verifyWebhook` the one the route token names, `handleWebhook` the webhook's.
- **Trunks** (Elastic SIP Trunking). `ensureTrunk` finds the account's trunk by name, or creates it (origination required). Origination addresses are synced by SIP URI: a new priority updates the address in place, new ones are added before old ones are removed. The disaster recovery URL is set, kept or cleared. Termination: the account's credential list named by `credentialRef`, created or rotated, attached to the trunk with a termination domain, and CA and US dialing turned on. Every field is read before it is written, so the same spec again writes nothing at Twilio (`twilio.test.ts` shows it from the requests). Past Twilio's 100 trunks an account a new trunk is refused (QUESTIONS.md Q3 to Q5, Q10, Q11).
- **Numbers.** Searched local numbers with voice and SMS; bought onto the trunk (`TrunkSid`) with the SMS URL; released.
- **Texts.** Only from a number the bound account holds, checked before sending (contracts Q199); segments from Twilio's answer, and settled on each status (QUESTIONS.md Q7).
- **Out-B** (9.2, Wave 2). Only with a caller ID the account holds or has verified. The call is placed with synchronous AMD (`DetectMessageEnd`); the AMD webhook's reply bridges a human to the engine's SIP address with the `X-DR-Task` header, or plays the voicemail after the beep, `unknown` included (QUESTIONS.md Q8). `hangUp` is idempotent.
- **Probe calls** (13.4; contracts Q270). `placeProbeCall` checks the input against `ProbeCallInputSchema` and the caller ID as for Out-B, then places a call with its script as inline TwiML (pauses, lines in en-CA or fr-CA, then a hang-up), `Timeout` as the ring limit and `TimeLimit` as the duration limit, with no AMD and no webhooks. `probeCallStatus` reads the call back (QUESTIONS.md Q14). `hangUp` ends a probe call too.
- **Caller IDs** (11.3). Twilio's verified caller IDs: Twilio calls the owner, who enters the code `verifyCallerId` returns (QUESTIONS.md Q6). Trust Hub registration is not built yet (QUESTIONS.md Q9).
- **Webhooks** (10.1). `X-Twilio-Signature` checked with the auth token of the route token's credential, over the full public URL and the form parameters. Twilio signs no time, so `signedAt` is null and the event ID (QUESTIONS.md Q2) is what de-duplicates.
- **Failures** are `VendorError`s: Twilio error 20005 (account not active) or a suspended account is `quota` whatever the status, 20429 or a plain 429 `rate_limited`, 401 and 403 `auth`, 404 `not_found`, 5xx and network errors `unavailable`, no answer in time `timeout`, other 4xx `invalid_request` (contracts Q6, Q194).

## Tests

`bun test packages/adapters/carrier-twilio`, and on Node 24 `node toolchain/testing/src/run-node.ts packages/adapters/carrier-twilio`. The suite runs against the HTTP fake with every feature but `outbound-registration` (QUESTIONS.md Q9): `failures`, `clock` and `probe-calls` run. Every key and token is a made-up value built at run time; numbers are fictional `+1 NPA 555 01xx`.

## Running against Twilio

The contract suite against a real account waits for the protected GitHub environment that only Yuri creates (contracts Q81), and needs a vendor side that can offer numbers and fail on demand, which a live account can't. Until then the operator can check a test account's keys from a shell, read-only:

```sh
TWILIO_ACCOUNT_SID=... TWILIO_API_KEY_SID=... TWILIO_API_KEY_SECRET=... TWILIO_AUTH_TOKEN=... \
  bun packages/adapters/carrier-twilio/test/live.ts
```
