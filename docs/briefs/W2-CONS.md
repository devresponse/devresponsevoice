# W2-CONS: Consent and do-not-call

Wave 2, started early with Wave 1 for the pilot (design 20.5, "Start with Wave 1, for the pilot"): pilot callers say "stop calling me" from the first day, and an opt-out given in the pilot must still count when outbound starts. The whole card is built now. Ready: Wave 0 is merged, Check 0 passed, and what this package reads is merged: contacts (W1-API), call verification (W1-APPT), events (W1-EVT) and the tool server that calls `recordPreference` (W1-TOOLS). The consent and do-not-call schemas of `/v1` and the tables in the schema spec were corrected for this brief (`QUESTIONS.md` Q40). Card: design section 20.5.

```text
You are building work package W2-CONS "Consent and do-not-call" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w2-cons-<slug>, from main, one per pull request.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W2-CONS reads" in docs/briefs/W2-CONS.md; and
design sections 2.3, 8 (`consents`, `do_not_call`, `dncl_scrubs`) and 11.3 ("Opt-out"), with the
rows of 10.3 (`recordPreference`), 10.4 ("Consents", "Do-not-call" and "Act as an organization")
and 12 ("Retention") that the endpoints and the purge need, in docs/design/devresponse-voice-design.md.
Read nothing else of the design unless a question forces you to.
You own: packages/outbound/consent/. Write nowhere else. Need a contract change? Open a contract
change request.
Build: the `consents` (append-only), `do_not_call` (by HMAC, with key rotation) and `dncl_scrubs`
tables; the ConsentService (recordPreference's service and "stop calling me" during a call, the
records from the API, the status and blocks the dialer will read, the do-not-call list); the
endpoints GET /v1/contacts/{id}/consents, POST /v1/consents, GET/POST/DELETE /v1/do-not-call;
the consent.changed event; the nightly purge of expired do-not-call entries.
Done when: consentServiceContract passes on Bun and Node 24 against Postgres with every feature
(contacts, stored-rows, key-rotation); do-not-call survives contact deletion; HMAC key rotation is
tested; one organization never reads or changes another's records; plus the definition of done in
AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in packages/outbound/consent/QUESTIONS.md, choose the
most conservative reading, and flag it in the pull request.
```

## The contracts W2-CONS reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 60,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a fake and a suite are used in a test |
| `src/domains/consent.ts` | The interface you implement, with every rule: the order of refusals, the do-not-call entry a withdrawal starts, records ordered by their own `at`, lookups under every key |
| `src/suites/consent.ts` with `src/suites/instance.ts` | The suite you pass, its driver and its features (`contacts`, `stored-rows`, `key-rotation`) |
| `src/fakes/consent.ts` | The reference implementation: read it where the interface leaves you unsure |
| `RecordPreferenceInputSchema`, `RecordPreferenceOutput`, the consent channel, purpose and status schemas, `CONSENT_BASIS` and `consentPurposesBlocking` in `src/tools.ts` | recordPreference's input and output, and which purposes a withdrawal blocks |
| `CallerVerification.state` and `CallVerificationState` in `src/domains/appointments.ts`; `FakeCallerVerification` in `src/fakes/appointments.ts` | A grant on an outbound call needs `subjectConfirmed` (OUT-6) |
| `ContactService` in `src/domains/contacts.ts`; `FakeContactService` in `src/fakes/contacts.ts` | The contact behind `GET /v1/contacts/{id}/consents` and `POST /v1/consents`, and the `contact_id` of the event |
| `consent.changed` in `src/events.ts` | The event every appended record sends |
| `RETENTION_DEFAULTS` in `src/constants.ts` | `DO_NOT_CALL_YEARS` (1) and `CONSENTS_AFTER_LAST_USE_YEARS` (3) |
| `QUESTIONS.md` entries Q19, Q21, Q64, Q125, Q161, Q162, Q233, Q242 and Q271 | What recordPreference records, whose identity a grant needs, calendar years, how a status and an opt-out are worked out, when an entry counts, key rotation, written consent, what staff acting for an organization may do, and the source an API record keeps |

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `wp/w2-cons-<slug>` (AGENTS.md rule 8). A suggested order: the tables and the service, passing the suite; then the routes and the event; then the purge and the runbook.
- **The folder doesn't exist yet.** `packages/outbound/consent/` is `@devresponse/voice-outbound-consent`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources.
- **The service and its wiring.** Export a factory, such as `createConsentService(services)`, that the integrator wires as `domains.consent` (AGENTS.md "Services"). Read the other services when a method runs, with `domain(services, key)`: `verification` (W1-APPT's CallerVerification), `contacts` (W1-API) and `events` (W1-EVT). Never construct them: the verification service asks yours before it texts a code, so the two need each other, and the server builds each once. Times come from `services.now`, never the database's clock. Your test harness passes fakes, and drives the suite's `confirmSubject` through the verification it gives the service. Once your service merges, the integrator wires it, and the tool server's `recordPreference` and the outbound `opted_out` outcome reach it.
- **Your tables.** `consents`, `do_not_call` and `dncl_scrubs` are in the schema spec (`packages/db/SCHEMA.md`, "W2"): create them in your own migrations as the spec gives them, with forced row-level security. `consents` is append-only (`voice_org_table('consents', true)`), and the organization purge deletes it as the platform, so also call `voice_platform_may_purge('consents')` (packages/db README). Migrations are named `<UTC timestamp>_outbound-consent_<what>.sql` (AGENTS.md rule 5), later than the latest on `main`. Tables beyond the spec need the integrator to add them to `SCHEMA.md` after the merge.
- **The HMAC and its keys** (`QUESTIONS.md` Q39). A number is kept as HMAC-SHA-256 of its E.164 string, made with `node:crypto`, never stored or logged in the clear. The keys are your own variable `DO_NOT_CALL_HMAC_KEYS` in your `env.ts`, read by the edge and the runner, in the same form as the API kit's `CALL_TOKEN_KEYS` (`packages/api-kit/src/call-token.ts`, `parseCallTokenKeys`), but with no upper limit on how many: `kid:secret` pairs separated by commas, newest first. The first key makes every new HMAC; lookups try every key (`e164_hmac = any(...)`); each row keeps its kid in `key_id`. Adding a number that is on the list under an older key deletes that row and inserts the number under the newest key, in one transaction. Keep the secrets in the contracts' `Secret` wrapper, so no log line can print one. `apps/server/check-env.json` already has a made-up value for the checks.
- **"Stop calling me"** (11.3; L-2). Voice, `any`, `withdrawn` puts the number on the do-not-call list in the same transaction, whichever method appends it, and from any source: a call (inbound or outbound), the API, an import. Ending the call politely is the agent's (its instructions and `endCall`), not this package's.
- **The routes** (`packages/api-kit/src/catalog/v1/outbound.ts`; your `routes.ts` exports an `OpenAPIHono` on the catalog's own route objects, as the other packages' do):
  - `GET /v1/contacts/{id}/consents`: the contact's records by its number, newest first by `at` (records with the same `at`, the last appended first), paged with the API kit's cursor paging. 404 when the contact doesn't exist. `contact_id` is the contact asked about.
  - `POST /v1/consents`: the contact's number, then `record` with source `{ kind: 'api', ref: source_ref }` (contracts Q271), `in_writing` as attested, and `at` (now when absent). A refusal of `record` is a 422; an unknown contact a 404.
  - `GET /v1/do-not-call?phone=`: `doNotCall`, as `{ listed, entry }`.
  - `POST /v1/do-not-call`: `addDoNotCall` with source `{ kind: 'api', ref: <the caller's kit user ID> }` (`c.get('caller')`; contracts Q271), 201 with the entry.
  - `DELETE /v1/do-not-call?phone=`: deletes the number's row under any key; 204 whether or not it was listed. The consent records stay, since they are append-only: a "stop calling me" record still makes `optedOut` true, so mayCall keeps refusing the number until a later grant on that channel. Say so in the route's README section.
  - The scope check already enforces what staff acting for an organization may do from the path (contracts Q242): they may add a do-not-call entry, but never record consent or remove an entry. Your routes don't check it again.
- **The event.** Every record appended, by any method, sends `consent.changed` in the same transaction through `domain(services, 'events')`, with the organization's contact for the number as `contact_id` (`ContactService.findByNumber`), null when there is none. A refusal sends nothing. Adding or removing a do-not-call entry sends no event: none is defined.
- **The nightly purge** (contracts Q161). A job in your `jobs.ts` deletes every organization's `do_not_call` rows whose `expires_at` has passed, as the platform, in batches (packages/jobs README). Lookups already ignore them from `expires_at` on, so the purge only keeps the table small. The same job counts rows whose `key_id` isn't in `DO_NOT_CALL_HMAC_KEYS`, such rows can't be found by any lookup, and logs one error line with a fixed message and the count, which W1-OPS's rules page on. Your `runbook.md` says how to rotate a key and when an old one may leave the variable (Q39).
- **Consent records are never purged in Wave 1** (`QUESTIONS.md` Q42). The organization purge removes an organization's records, and nothing else does.
- **The National DNCL.** Build the `dncl_scrubs` table and `dnclScrub`, which reads it. The scrubs themselves, and `/v1/ops/dncl/scrubs` and `/v1/ops/dncl/refresh`, come with selling (W5-CAMP, 20.5), which will need a way to write your table: a change request then.
- **Tenant isolation.** A test proves that one organization can't read or change another's consents, do-not-call entries or scrubs, through the service and through every route (AGENTS.md "Tenant isolation"). The suite's own isolation tests run against your harness too.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build any made-up key at run time from short parts. Use only fictional numbers (`+1 NPA 555 01xx`).
