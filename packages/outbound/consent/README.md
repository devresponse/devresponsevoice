# packages/outbound/consent

`@devresponse/voice-outbound-consent` (W2-CONS; design 8, 10.3 recordPreference, 11.2 steps 3 and 4, 11.3 "Opt-out", L-1, L-2, L-6): consent records, the organization's do-not-call list and the National DNCL scrubs. It implements the contracts' `ConsentService`.

Started with Wave 1 for the pilot (design 20.5): a caller can say "stop calling me" from the first day, and an opt-out given in the pilot still counts when outbound calling starts.

## What's here

| Path | What |
| --- | --- |
| `src/service.ts` | `PostgresConsentService`: recordFromCall (recordPreference), record, status, taskConsent, taskConsentInWriting, optedOut, history, addDoNotCall, doNotCall, dnclScrub, with `consent.changed` |
| `src/keys.ts` | `DO_NOT_CALL_HMAC_KEYS`: `parseDoNotCallKeys`, and the number's HMAC under every key (`digestsOf`) |
| `src/env.ts` | `DO_NOT_CALL_HMAC_KEYS`, required on the edge and the runner |
| `src/deps.ts` | What the service reads from other packages (`verification`, `contacts`, `events`), resolved when a method runs |
| `src/factories.ts` | `createConsentService(services)`, which the server wires as `consent` |
| `migrations/` | `consents` (append-only), `do_not_call`, `dncl_scrubs` |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## Wiring

```ts
import { createConsentService } from '@devresponse/voice-outbound-consent';

services.domains.consent = createConsentService(services); // keys from DO_NOT_CALL_HMAC_KEYS
```

The service reads `verification` (W1-APPT), `contacts` (W1-API) and `events` (W1-EVT) through `domain(services, key)` when a method runs, so it may be wired before or after them. The verification service reads this one before it texts a code (`optedOut`), so neither constructs the other.

## Rules it keeps

- **Per organization.** Every method runs in the organization's transaction; forced row-level security keeps each organization to its own records, entries and scrubs (L-1: "consent per organization").
- **Append-only.** `consents` takes only inserts from the organization's role; the platform may delete them, which only the organization purge does. Records are never purged on their own in Wave 1 (briefs QUESTIONS.md Q42).
- **Order.** Records are ordered by their own `at`, when the consent was given; at the same `at` a withdrawal wins over a grant, and otherwise the order appended decides (contracts Q125; QUESTIONS.md Q1).
- **"Stop calling me".** A record with channel `voice`, purpose `any` and status `withdrawn` puts the number on the do-not-call list in the same transaction, whichever method appends it and from any source: a call, the API, an import, a message (11.3; L-2). Ending the call politely is the agent's, not this package's.
- **Do-not-call by HMAC.** The list stores HMAC-SHA-256 of the E.164 string under the newest key of `DO_NOT_CALL_HMAC_KEYS`, with the key's kid, never the number, and has no link to contacts, so it survives a contact's deletion (L-2). Lookups try every key; adding a number listed under an older key moves it to the newest, in one transaction (contracts Q162). An entry lasts 1 calendar year from when it was added, in UTC (contracts Q161), and stops counting at `expires_at`.
- **Events.** Every record appended sends `consent.changed` in the same transaction, with the organization's contact for the number as `contact_id` (null when there is none). A refusal sends nothing, and so does a do-not-call entry.
- **Times** come from `services.now`, never the database's clock.

## Configuration

| Variable | Roles | What |
| --- | --- | --- |
| `DO_NOT_CALL_HMAC_KEYS` | edge, runner (required) | `kid:secret` pairs separated by commas, newest first, as many as needed. A kid is 1 to 64 letters, digits, `_` or `-`; a secret at least 43 base64 characters (`openssl rand -base64 32`). The first makes every new HMAC; every one is tried on a lookup. Rotation: runbook.md. A secret: only in the hosting platform's secret store. |

## Testing

`bun test packages/outbound/consent` and `node toolchain/testing/src/run-node.ts packages/outbound/consent`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). `test/contract.test.ts` runs the contracts' `consentServiceContract` with every feature (`contacts`, `stored-rows`, `key-rotation`); `test/service.test.ts` covers the event, the shared transaction, the stored HMAC and its move to a new key, additions at the same time and row-level security.
