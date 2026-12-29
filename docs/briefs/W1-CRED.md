# W1-CRED: Organization credentials

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-CRED "Organization credentials" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-cred-credentials, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-CRED reads" in docs/briefs/W1-CRED.md; and
design sections 7.5 and 12, and the "Credentials" rows of 10.4 and 16, in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: modules/ops/credentials/ and packages/adapters/kms-aws/. Write nowhere else. Need a contract
change? Open a contract change request.
Build: envelope encryption with KMS wrapping and a data-key cache; credentialFor, with no fallback
for an organization's own carrier account (7.5 "Resolution"); a cache cleared by NOTIFY
credentials_changed; validation on save and daily; /v1/credentials*; /v1/ops/credentials*; owner
emails. Your resolver is the contracts' CredentialResolver and passes credentialResolverContract;
the AWS KMS adapter and your local wrapper pass keyWrapperContract, on Bun and Node 24.
Done when: the test list in section 16 ("Credentials") passes, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/ops/credentials/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-CRED reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/vendors/credentials.ts` | `CredentialResolver` (`credentialFor`, `byRouteToken`, `byId`, `reportFailure`), the credential shapes, `Secret`, the default IDs (`env:<vendor>`), `CREDENTIAL_VENDORS`, `CARRIER_VENDORS` and `OwnCarrierUnavailableError` |
| `credentialResolverContract` in `src/suites/credentials.ts`, with `src/suites/instance.ts` | The suite your resolver passes, and its driver (`save`, `setStatus`, `setBreakerOpen`, `remove`, `alerts`) |
| `src/fakes/credentials.ts` and `test/credentials.test.ts` | `FakeCredentialResolver`, which other packages use in place of yours, and how the suite runs against it, alone and reading a breaker |
| `src/vendors/key-wrapper.ts`, `keyWrapperContract` in `src/suites/key-wrapper.ts`, `src/fakes/key-wrapper.ts` | The interface the AWS KMS adapter and your local wrapper implement, the suite both pass (features `rotation` and `failures`), and `FakeKeyWrapper`, how a wrapper that passes looks |
| `BreakerState` and `HealthAccount` in `src/vendors/dependency.ts`; `FakeHealthRecorder` in `src/fakes/adapter-lookup.ts` | Whether an organization's own account has an open breaker, which W1-FAIL builds this wave (7.3) |
| `check(credential)` in `src/vendors/voice-engine.ts` and `src/vendors/carrier.ts`; `src/vendors/errors.ts` | How a key is validated through its vendor's adapter, and the `VendorError` it throws (Q13) |
| `src/vendors/mailer.ts` and `src/fakes/mailer.ts` | The email adapter the owner emails go through |
| `src/domains/people.ts` and `src/fakes/people.ts` | `PeopleDirectory.list(orgId, 'owners')`: whom the owner emails go to (Q209, Q243) |
| `ORG_CREDENTIALS` in `src/constants.ts` | The 30-second cache, the daily re-check, the last 4 characters and Twilio's 100 trunks. Use the constants, never the numbers |
| `credential.invalid` in `src/events.ts`, with `EventSink` | The event a refused key raises |
| `QUESTIONS.md` entries Q2, Q5, Q6, Q9, Q11, Q13, Q29, Q51, Q73, Q74, Q202, Q209 and Q243 | The readings behind the interfaces: webhook secrets (Q2), versions and what a call keeps (Q5, Q73), a quota failure (Q6), the termination password (Q9), the key wrapper (Q11), checks (Q13), the one event (Q29), no credentials under `DR-Act-As` (Q51), alerts (Q74), an organization's own carrier account (Q202), and the owners and their emails (Q209, Q243) |

## Notes for this repository as it is today

- **The folders don't exist yet.** `modules/ops/credentials/` is `@devresponse/voice-credentials`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API. `packages/adapters/kms-aws/` is `@devresponse/voice-adapter-kms-aws`, an adapter, the only kind that may import a vendor SDK; it may import the contracts, `packages/core` and the test API (`workspace-layout.json`).
- Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. Every query runs inside `withOrg` or `withPlatform`; a pooled connection starts with no privilege at all.
- **The table is yours.** `credentials` is listed in `packages/db/SCHEMA.md` with W1-CRED as its owner; your own migration creates it with `voice_org_table(...)`. One row per version, as Q5 and Q73 say. CI refuses a migration that sorts before or with the latest one on `main` (AGENTS.md rule 5).
- **The key wrapper.** The AWS KMS adapter wraps each row's data key with the row's ID in the encryption context. The "local fake" on your card is a wrapper of your own for development, such as one whose key comes from the environment; the contracts' `FakeKeyWrapper` can't serve, because the contracts' fakes may be imported by tests only (`testOnlyImports` in `workspace-layout.json`). It must never run in production: the role refuses to start with it there. Record how it knows. Unwrapped data keys are cached in memory, so KMS is not on the call path (7.5).
- **Other packages encrypt with your wrapper too.** W1-EVT keeps each webhook endpoint's signing secret as an envelope through the contracts' `KeyWrapper`, and `apps/server` passes it your wrapper (`docs/briefs/W1-EVT.md`). Export it so the integrator can wire it.
- **The operator's defaults.** The seven names in 7.5 ("Default credential") are read at boot by the edge and the runner, declared in your `src/env.ts` (AGENTS.md rule 4). `bun run smoke` starts the roles with only the values in `apps/server/check-env.json`, which is the integrator's: give the integrator, in your first pull request, placeholder values your schemas accept (never a real key), and it adds them before your merge. Never print a value; `Secret` keeps one out of logs.
- **The cache.** Each process caches for `ORG_CREDENTIALS.CACHE_TTL_MS`, and `NOTIFY credentials_changed` clears every copy at once. `LISTEN` needs a direct connection outside the pool, never through a transaction-mode pooler. `bun run smoke` starts the roles against a database without migrations (STATUS.md, F5's row): a role that can't `LISTEN` must still start, and keep retrying.
- **Validation.** On save, daily and at once after a failure (7.5 "Validation"), through the `check(credential)` of the adapter whose `vendor` matches, found through the adapter lookup, never by naming a vendor in code (AGENTS.md, "No vendor lock-in"). Use `FakeAdapterLookup` and the engine and carrier fakes in tests. The daily re-check is a job in `src/jobs.ts` (`defineJob` from `packages/jobs`, whose README shows schedules); job data carries IDs only.
- **An organization's own carrier account** (Q202). `credentialFor` throws `OwnCarrierUnavailableError` and never gives the default for it. Telling the owners when the breaker on that account opens is W1-FAIL's, with you: agree on the hand-off in your `QUESTIONS.md`, as W1-FAIL's brief asks of it.
- **Owner emails** go to `PeopleDirectory.list(orgId, 'owners')`, which W1-API builds this wave; use `FakePeopleDirectory` in tests. The list may be empty, and the operator is alerted in every case (Q209). A `PeopleLookupError` means retry later, never "nobody to tell". Whether repeated quota alerts are throttled, and through which channel the operator hears, is yours to decide (Q74): choose the conservative way and record it.
- **Routes.** `listCredentials`, `putOpenAiCredential`, `putTwilioCredential`, `verifyCredential` and `deleteCredential` are declared in `packages/api-kit/src/catalog/v1/calls.ts`, and `listOpsCredentials` and `recheckOpsCredential` in `packages/api-kit/src/catalog/ops/platform.ts`. Pass the catalog's own route objects to `createRouter` in your `src/routes.ts`. The API kit refuses `/v1/credentials` under `DR-Act-As` (Q51). A response shows no more of a secret than its last 4 characters (`secret_last4`; `Secret.last4`).
- **The termination password is yours** (`docs/briefs/QUESTIONS.md` Q7): its storage, its rotation job and the interface `prepare` and the dialer use, which you propose by contract change request. Nothing dials out before Wave 2, so the change request comes first; the storage can follow in a later pull request.
- **Open for Yuri, build to the reading.** Contracts Q6: an organization account's breaker opens at its first `quota` failure. Q73: whether `DELETE /v1/credentials/{vendor}` waits for calls still on the credential; until Yuri answers, a call that started on it keeps reading its version, as Q5 says.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"). Section 16's list, one test each: an organization's own key; no key (the default); a key that fails after verification (the default, and the owners told); a key rotated mid-call (the call keeps its version); an organization's own Twilio account that fails (nothing falls back, its texts and outbound calls wait, its owners are told). Add the two-organization isolation test AGENTS.md asks for.
