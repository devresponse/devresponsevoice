# W1-FAIL: Failover mechanism

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-FAIL "Failover mechanism" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-fail-failover, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-FAIL reads" in docs/briefs/W1-FAIL.md; and
design sections 7.2, 7.3, 7.4 and 13.1 in docs/design/devresponse-voice-design.md. Read nothing
else of the design unless a question forces you to.
You own: modules/ops/failover/. Write nowhere else. Need a contract change? Open a contract change request.
Build: withFailover; breakers per adapter and account (the rate rule with its minimum volume,
three failed probes in a row on the platform's account, 429s treated as capacity); the capacity
check before switching; the automatic switch; an organization's own carrier account that can't be
used passing through without a fallback; /v1/ops/vendors/*; the vendor.* events. They are the
contracts' Failover, HealthRecorder and BreakerState, and pass failoverContract on Bun and Node 24.
Done when: every rule in 7.3 has a test, and one organization's failing account never moves the
platform binding, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/ops/failover/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-FAIL reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines, and most of it is other interfaces' fakes and suites.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, how a suite is run ("Contract suites") and what an optional feature is |
| `src/vendors/dependency.ts` | The dependency list, `MANUAL_ONLY_DEPENDENCIES`, `AUTO_SWITCH_TARGETS` and `autoSwitchAllowed`, `BindingSchema`, `AdapterLookup`, and the interfaces you build: `Failover` (`withFailover`, `FailoverOptions`), `HealthRecorder` (`HealthSample`, `HealthAccount`) and `BreakerState` |
| `src/vendors/errors.ts` | `VendorError`, the failure kinds and `countsTowardBreaker` |
| `src/vendors/credentials.ts`, the `credentialFor` part | How the account a sample counts against is found, and `OwnCarrierUnavailableError`, thrown when an organization's own carrier account can't be used and can't fall back |
| `failoverContract` in `src/suites/adapter-lookup.ts`, with `src/suites/instance.ts` | The suite you pass ("every rule in 7.3 has a test"). `adapterLookupContract` in the same file is F5's, already merged |
| `src/fakes/adapter-lookup.ts` and `test/adapter-lookup.test.ts` | `FakeAdapterLookup`, `FakeHealthRecorder` and `FakeFailover`, which other packages use in place of yours, and how the suites are run against them |
| `BREAKER_RULE`, `VENDOR_SWITCHING` and `SYNTHETIC_PROBES` in `src/constants.ts` | The breaker's numbers, the 20% headroom and switch-back after 15 minutes of passing probes, and the probes' rhythm. Use the constants, never the numbers |
| `vendor.failover` and `vendor.switched_back` in `src/events.ts`, with `EventSink` | The operator events a switch emits |
| `QUESTIONS.md` entries Q4, Q6, Q69 to Q72, Q194, Q195, Q197, Q199 and Q202 | The readings behind the interfaces: whose account work counts against, how a failure reaches a breaker, what an open breaker does to new work and what closes it, what counts as an attempt and a failure, where an automatic switch goes, probes without traffic, the dependencies that never switch by themselves, and an organization's own carrier account |

## Notes for this repository as it is today

- `modules/ops/failover/` doesn't exist yet. Its name, kind and allowed imports are in `workspace-layout.json`: `@devresponse/voice-failover`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API.
- Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. Every query runs inside `withOrg` or `withPlatform`; a pooled connection starts with no privilege at all.
- **F5's lookup is merged.** `createAdapterLookup` in `packages/jobs` reads `vendor_bindings` with a 5-second cache, so a switch you write reaches every process within one cache lifetime plus one read (`packages/jobs/QUESTIONS.md` Q6). Your `withFailover` runs on that lookup; don't keep a second copy of the bindings. Breakers are yours (the F5 card says "breakers come in W1-FAIL").
- **Tables.** `vendor_bindings` and `vendor_health` are F2's platform tables (`packages/db/SCHEMA.md`): read and write them inside `withPlatform`. An organization's transaction can't reach them. The first binding rows are the integrator's (`docs/briefs/QUESTIONS.md` Q8), so your routes must answer sensibly for a dependency that has no row yet, and your tests write their own rows. A new table of your own needs your own migration, named and placed as AGENTS.md rule 5 says; CI refuses one that sorts before or with the latest on `main`.
- **Routes.** `listVendors`, `failoverVendor`, `switchBackVendor` and `prepareVendor` are declared in `packages/api-kit/src/catalog/ops/platform.ts`. Pass the catalog's own route objects to `createRouter` in your `src/routes.ts`. A switch of `payments` lists an extra permission on its route (`x-voice-extra-permissions`), which your handler checks, as the API kit README says. `prepare` calls the chosen adapter's optional `prepare(credential)` (10.6), which creates the fallback's accounts, agents, webhooks and trunks (7.4).
- **Events.** `vendor.failover` and `vendor.switched_back` are operator events, emitted in a `PlatformTransaction` through an `EventSink`. W1-EVT builds the real sink in this wave; take it as a parameter and use `FakeEventSink` in tests.
- **Probes.** W1-OPS makes the synthetic probe calls and records each one through your `HealthRecorder` with `probe: true`. You count them (`BREAKER_RULE.FAILED_PROBES_IN_A_ROW` on the platform's own account) and decide switch-back from them; you don't place them.
- **Credentials.** W1-CRED builds `credentialFor` in this wave and reads your `BreakerState` (an organization account's open breaker sends that organization's work to the default account). Use the contracts' fakes for both sides. The trunk termination password belongs to W1-CRED, not to you (`docs/briefs/QUESTIONS.md` Q7).
- **Owners told.** Contracts open item Q199/Q202: telling an organization's owners when the breaker on its own carrier account opens is yours, with W1-CRED, which sends owner emails. Agree on the hand-off in your `QUESTIONS.md` and flag it in the pull request.
- **Open for Yuri, build to the reading.** Contracts Q6: an organization account's breaker opens at its first `quota` failure, without 7.3's minimum volume, as `BREAKER_RULE`, `FakeAdapterLookup` and the suite already do. Build that until Yuri answers.
