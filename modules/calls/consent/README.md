# modules/calls/consent

`@devresponse/voice-outbound-consent` (W2-CONS; design 8, 10.3 recordPreference, 11.2 steps 3 and 4, 11.3 "Opt-out", L-1, L-2, L-6): consent records, the organization's do-not-call list and the National DNCL scrubs. It implements the contracts' `ConsentService`.

Started with Wave 1 for the pilot (design 20.5): a caller can say "stop calling me" from the first day, and an opt-out given in the pilot still counts when outbound calling starts.

## What's here

| Path | What |
| --- | --- |
| `src/service.ts` | `PostgresConsentService`: recordFromCall (recordPreference), record, status, taskConsent, taskConsentInWriting, optedOut, history, addDoNotCall, doNotCall, dnclScrub, with `consent.changed` |
| `src/keys.ts` | `DO_NOT_CALL_HMAC_KEYS`: `parseDoNotCallKeys`, and the number's HMAC under every key (`digestsOf`) |
| `src/env.ts` | `DO_NOT_CALL_HMAC_KEYS`, required on the edge and the runner |
| `src/routes.ts`, `src/api.ts` | `GET /v1/contacts/{id}/consents`, `POST /v1/consents`, `GET`, `POST`, `DELETE /v1/do-not-call` (below) |
| `src/purge.ts`, `src/jobs.ts` | `consent.do_not_call_purge`, nightly at 03:53 UTC: deletes expired do-not-call entries in batches, as the platform, and logs one error line (`UNKNOWN_KEY_ALERT`) when rows sit under a kid no longer in `DO_NOT_CALL_HMAC_KEYS` |
| `src/retention.ts`, `src/jobs.ts` | `consent.records_purge`, nightly at 03:57 UTC: deletes consent records out of use for 3 calendar years, as the platform, organization by organization, in keyset batches by `seq` |
| `src/deps.ts` | What the service reads from other packages (`verification`, `contacts`, `events`), resolved when a method runs |
| `src/factories.ts` | `createConsentService(services)`, which the server wires as `consent` |
| `src/tables.ts` | The tables (`core.consents`, `calls.do_not_call`, `calls.dncl_scrubs`) and the source mapping (`call` → `calls`, `message` → `sms`, `api`, `import`) onto `source_module` / `source_id` |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## Wiring

```ts
import { createConsentService } from '@devresponse/voice-outbound-consent';

services.domains.consent = createConsentService(services); // keys from DO_NOT_CALL_HMAC_KEYS
```

The service reads `verification` (W1-APPT), `contacts` (W1-API) and `events` (W1-EVT) through `domain(services, key)` when a method runs, so it may be wired before or after them. The verification service reads this one before it texts a code (`optedOut`), so neither constructs the other.

## Modules and tables

The package belongs to the calls module and runs its queries in `inModule(tx, 'calls')`: the do-not-call list and the scrubs are `calls.do_not_call` and `calls.dncl_scrubs` (calls baseline), and the consent records `core.consents` (core baseline), which the calls role may read. The two core writes are kind (b) calls in the same transaction: `appendConsentRecord` appends a record in a nested `inModule(tx, 'core')`, so "stop calling me" still writes the record and the do-not-call entry atomically; and `consent.records_purge` deletes as `voice_core_platform`. The record's `contact_id` is the contact whose phone identity is the number, when there is one. `consent.changed` is emitted inside the calls module, so its outbox row is `calls.consent.changed.v1`.

## Rules it keeps

- **Per organization.** Every method runs in the organization's transaction; forced row-level security keeps each organization to its own records, entries and scrubs (L-1: "consent per organization").
- **Append-only.** `consents` takes only inserts from the organization's role; only the platform may delete them: the organization purge, and the nightly `consent.records_purge` (03:57 UTC), which deletes records out of use for 3 calendar years (briefs QUESTIONS.md Q42, decided by Yuri on 9 December 2026; QUESTIONS.md Q4). A record is in use while `status` still reads it for some purpose of its number and channel, or while it is the newest grant or newest "stop calling me" on its channel, which `optedOut` reads. Deleting such records never changes an answer of the service; do-not-call entries keep their own 1-year rule.
- **Order.** Records are ordered by their own `at`, when the consent was given; at the same `at` a withdrawal wins over a grant, and otherwise the order appended decides (contracts Q125; QUESTIONS.md Q1).
- **"Stop calling me".** A record with channel `voice`, purpose `any` and status `withdrawn` puts the number on the do-not-call list in the same transaction, whichever method appends it and from any source: a call, the API, an import, a message (11.3; L-2). Ending the call politely is the agent's, not this package's.
- **Do-not-call by HMAC.** The list stores HMAC-SHA-256 of the E.164 string under the newest key of `DO_NOT_CALL_HMAC_KEYS`, with the key's kid, never the number, and has no link to contacts, so it survives a contact's deletion (L-2). Lookups try every key; adding a number listed under an older key moves it to the newest, in one transaction (contracts Q162). An entry lasts 1 calendar year from when it was added, in UTC (contracts Q161), and stops counting at `expires_at`.
- **Events.** Every record appended sends `consent.changed` in the same transaction, with the organization's contact for the number as `contact_id` (null when there is none). A refusal sends nothing, and so does a do-not-call entry.
- **Times** come from `services.now`, never the database's clock.

## Endpoints

Each uses the catalog's own route object (`packages/api-kit/src/catalog/v1/outbound.ts`); the scope check enforces what staff acting for an organization may do from the path (contracts Q242): read everything, add a do-not-call entry, never record consent or remove an entry. The handlers don't check it again.

| Route | What |
| --- | --- |
| `GET /v1/contacts/{id}/consents` | The records for the contact's number, newest first by `at` (the last appended first at the same `at`), with cursor paging. `contact_id` is the contact asked about. 404 when the contact doesn't exist. |
| `POST /v1/consents` | Records for the contact's number with source `{ kind: 'api', ref: source_ref }`, the organization's own reference (contracts Q271), `in_writing` as attested and `at` (now when absent). 201 with the record; 404 for an unknown contact; 422 when `record` refuses (a grant for `any`, a blank wording, a time in the future). "Stop calling me" also lists the number. |
| `GET /v1/do-not-call?phone=` | `{ listed, entry }`: the entry while it counts, never the number. |
| `POST /v1/do-not-call` | Adds the number with source `{ kind: 'api', ref: <the caller's kit user ID> }` (contracts Q271) for a calendar year; 201 with the entry. Adding it again restarts its year. |
| `DELETE /v1/do-not-call?phone=` | Removes the number's entry under any key; 204 whether or not it was listed. **The consent records stay**, since they are append-only: a "stop calling me" record still makes `optedOut` true, so mayCall keeps refusing the number until a later grant on that channel. |

Removing an entry reads the keys of the service the server wired (`createConsentService`); a stand-in that isn't one answers 500.

## Configuration

| Variable | Roles | What |
| --- | --- | --- |
| `DO_NOT_CALL_HMAC_KEYS` | edge, runner (required) | `kid:secret` pairs separated by commas, newest first, as many as needed. A kid is 1 to 64 letters, digits, `_` or `-`; a secret at least 43 base64 characters (`openssl rand -base64 32`). The first makes every new HMAC; every one is tried on a lookup. Rotation: runbook.md. A secret: only in the hosting platform's secret store. |

## Testing

`bun test modules/calls/consent` and `node toolchain/testing/src/run-node.ts modules/calls/consent`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). `test/contract.test.ts` runs the contracts' `consentServiceContract` with every feature (`contacts`, `stored-rows`, `key-rotation`); `test/service.test.ts` covers the event, the shared transaction, the stored HMAC and its move to a new key, additions at the same time and row-level security; `test/purge.test.ts` the nightly do-not-call purge and its error line; `test/retention.test.ts` the consent record purge; `test/api.test.ts` covers every route, paging, the sources kept, `DR-Act-As` and one organization never reaching another's records.
