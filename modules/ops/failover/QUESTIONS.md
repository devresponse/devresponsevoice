# Questions: W1-FAIL Failover mechanism

Questions the design didn't answer while building W1-FAIL, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. Contracts Q6 (an organization account opens at its first `quota` failure) is still open for Yuri and is built to its reading.

### Q1. Where do the breakers live, so every process sees the same ones?

**Design.** 7.3 gives the rule per adapter and account. packages/db SCHEMA.md: "W1-FAIL computes the breakers from [`vendor_health`] and keeps any state of its own in its own table." The edge, the runner and W1-CRED's `credentialFor` all need the same answer.

**Reading.** In the Voice database. `failover_breakers` holds one row per breaker (opened at, the last sample that no longer counts, failed probes in a row, probes in flight). Recording a sample locks that row, inserts the sample and applies the rule in one platform transaction, so concurrent samples of one breaker are judged one at a time and ten failures arriving together open it, and switch, once. The attempts are the account's `vendor_health` rows since the breaker last opened or closed, younger than 60 s. The gate reads the row without a lock while it is closed. Cost: one read before each new piece of work, one short transaction after it. An in-process breaker would be cheaper but would let the edge keep calling a vendor the runner's probes found down, and W1-CRED could not read it.

### Q2. Who knows the calls at once and the fallback's limit for the capacity check?

**Design.** 7.3: switch "only if the current number of calls at once fits within the fallback's known limit with 20% headroom". 13.2 lists limits per vendor tier. Neither number is W1-FAIL's.

**Reading.** The composition root passes a `CapacityCheck`. `headroomCapacityCheck({ callsAtOnce, limitOf })` applies the 7.3 rule with `VENDOR_SWITCHING.AUTO_SWITCH_HEADROOM_RATIO`: a fallback with no known limit (`null`, such as email or LLM jobs) always fits, one with limit 0 never does. The option is required, so no build switches without someone deciding the limits. A check that fails keeps the work where it is and pages the operator (`switchDecided`, outcome `no_capacity`).

### Q3. Who tells an organization's owners when the breaker on its own carrier account opens?

**Design.** 13.1: an organization's own Twilio account that fails: "its owners are told at once". Contracts Q199/Q202 open item: W1-FAIL with W1-CRED, which sends owner emails.

**Reading.** W1-FAIL detects, W1-CRED tells. After the opening commits, `FailoverAlerts.breakerOpened(opening)` is called for every breaker that opens, organization accounts included (`opening.account` names the organization and credential). The composition root forwards organization openings to W1-CRED, which knows whether the credential is at a carrier (`CARRIER_VENDORS`), finds the owners through `PeopleDirectory.list(orgId, 'owners')` and emails them, as it does for `reportFailure`. W1-FAIL never emails and never reads people. An alert that throws is logged and never fails the work. For W1-CRED to confirm: an entry point such as `CredentialResolver.reportAccountOpen(credentialId)` would make this a contract instead of wiring; that needs a contract change request.

### Q4. Who calls `CredentialResolver.reportFailure` when an organization's key is refused or out of credit?

**Design.** 7.5 "On failure" and Q6: `auth` marks the credential invalid and `quota` alerts owners; the contract says W1-CRED does it through `reportFailure`, not who calls it.

**Reading.** `withFailover` can, because it alone knows which credential the work ran on: with the `credentialFailures` option, an `auth` or `quota` failure on an organization account is reported to `reportFailure(credentialId, kind, message, version)`, with the version the work ran on, so a refusal of a key the owner has replaced since doesn't mark the new one invalid (contracts Q248). The option is off by default, so an adapter that already reports doesn't report twice; the integrator turns it on for one of the two. Failures on the default account are never reported there.

### Q5. What happens when the database can't be reached?

**Design.** Not said.

**Reading.** The gate fails open: when the breaker can't be read, the work runs and the error is logged, because refusing every vendor call would turn a database blip into an outage of every vendor. A sample that can't be written is logged and never replaces the work's result or error: the vendor call already happened, and an error would make the caller retry it (a second email, a second call).

### Q6. What do the routes answer for a dependency with no binding row yet?

**Design.** The first rows are the integrator's (docs/briefs/QUESTIONS.md Q8).

**Reading.** `GET /v1/ops/vendors` lists only the dependencies that have a row. `POST …/failover|switch-back|prepare` on one without a row answers 404 `not_found` ("has no binding yet"). `withFailover` on one throws, as F5's lookup does: no row, no adapter to guess.

### Q7. Is switch-back checked on the server, and can `failover` move back to the primary?

**Design.** 7.3: "The Voice UI's operator screens offer it once the primary's probes have passed for 15 minutes, by calling `POST /v1/ops/vendors/{dependency}/switch-back`."

**Reading.** Checked on the server too, so the CLI can't skip it: switch-back needs the primary's platform breaker closed, a passing probe after its last failed one at least 15 minutes ago (`VENDOR_SWITCHING.SWITCH_BACK_AFTER_PROBES_PASS_MS`), and its latest probe within those 15 minutes (probes that stopped prove nothing). Otherwise 409. `failover` refuses the primary as a target and points to switch-back. There is no force option: if Yuri wants one for emergencies (both adapters failing), it needs a field in `VendorSwitchSchema`, which is a catalog change.

### Q8. What does `prepare` do, and for which adapters?

**Design.** 7.3: "`drv ops prepare <dependency>` creates its accounts, vendor-side agents, voices, webhooks, trunks and termination credentials" to make a fallback Ready. 10.6: an adapter's optional `prepare(credential)` (only `VoiceEngine` has one today). `search.index`: "prepare … Backfills and verifies the external index".

**Reading.** `prepare` picks `to`, or the first Coded adapter after the active one, runs its `prepare` with the operator's default credential at its vendor (`byId('env:<vendor>')`), outside any transaction so a slow vendor holds no lock, then runs its `check(credential)` and marks it Ready if it was Coded. A failed `prepare` or `check` answers 409 and the adapter stays Coded, because 7.2 defines Ready as a fallback whose `check()` passes. An adapter with neither method can't be verified and is refused with 409 too. Organizations' own credentials aren't prepared here: they get their vendor-side objects when they save their key (W1-CRED). `search.index` answers 409: its backfill and verification belong to the search index package (7.6), which should mark the adapter Ready when verified.

### Q9. How do the discovered routes reach this process's services?

**Design.** AGENTS.md rule 4: the server discovers `src/routes.ts`, which exports a router.

**Reading.** Resolved by the integrator's services convention (api-kit README, "Reaching the database and other services"): each handler builds its `VendorOps` from `services(c)` and reads `domain(…, 'credentials')` and `domain(…, 'platformEvents')` only when it needs them, so listing works before W1-CRED and W1-EVT are wired and a switch answers a logged 500 until then. W1-FAIL itself is wired with `createFailoverServices` (README, "Wiring it").

### Q10. What is a "healthy" adapter in `GET /v1/ops/vendors`?

**Design.** The catalog has `healthy`, `breaker` and `checked_at` per adapter; 10.4 doesn't define healthy.

**Reading.** Its platform breaker is closed and its latest default-account sample (traffic or probe) passed. An adapter with no sample yet is not healthy: nothing proves it is. `checked_at` is that sample's time, or null. Organization accounts don't count: one organization's failing key says nothing about the vendor.

### Q11. Where does an operator's `failover` go when `to` is left out, and what does it check?

**Design.** `VendorSwitchSchema`: "the next Ready one when left out".

**Reading.** The first Ready adapter after the active one in the order, without wrapping round (as contracts Q71 for the automatic switch). It works in manual mode and on dependencies only an operator switches, and doesn't run the capacity check or look at the target's breaker: the operator decides. The target must be Ready: a Coded adapter can't take traffic (7.4), so `prepare` comes first.

### Q12. Does an organization account's breaker survive a new key?

**Design.** 7.3: breakers per account. Contracts: a new key is a new version of the same credential ID.

**Reading.** Yes: the breaker is keyed by credential ID, so a key saved while it is open waits for the probe after 5 minutes, like the old one. The organization's work uses the default meanwhile (or waits, on its own carrier account). W1-CRED may close it sooner when it validates a new version; that would need a way to reset a breaker, which `BreakerState` doesn't offer.

### Q13. Who purges `vendor_health`?

**Design.** 8 and 12 don't give its retention. Every adapter call adds a row.

**Reading.** Not this package, for now. The breakers read only the last minute and switch-back the last 15 minutes, so any retention of a day or more is safe for them. F2 granted the platform the purge (`voice_platform_may_purge`); a retention job belongs with the other retention purges (W1-OPS or the integrator).

### Q14. What else must move when a dependency switches?

**Design.** 7.1: `carrier.numbers` follows `carrier`. 7.3 lists what each switch implies: the inbound trunk's origination for `voice.inbound`, the routes for `voice.outbound` and `outbound.routes`, re-embedding for `embeddings`.

**Reading.** Two parts. Inside this package, an operator's `failover` of `carrier` also moves `carrier.numbers` in the same transaction when it is on the same carrier, and `switch-back` moves it back the same way, with one `vendor.failover` or `vendor.switched_back` event for each. Everything else is the owning package's work, so `createFailoverServices` takes an `effects` option, one function per dependency, called after every switch commits (automatic, operator failover, switch-back) with `{ dependency, from, to, by, kind, at }`. A failing effect is logged and paged through `alerts.effectFailed`, and the switch stays: undoing it could move work back onto the adapter that failed. The integrator wires the effects in apps/server (W1-INFRA's ensureTrunk origination, the outbound route order, the embeddings re-embed).

### Q15. What happens when the automatic switch itself fails?

**Design.** 7.3 says the breaker opens and work moves; it doesn't say what happens when the move throws.

**Reading.** The breaker's opening is recorded first. The capacity check and the switch run inside a savepoint (`SAVEPOINT failover_switch`) in the same transaction, using that transaction, so they need no second pooled connection. If either throws, the savepoint is rolled back, the breaker stays open, the binding is unchanged and the decision `switch_failed` (with the error's message) is paged, like `no_capacity`. A test runs this on a pool of two connections.

### Q16. Should a 429 that slows inbound calls page someone? (for the integrator)

**Design.** BREAKER_RULE treats 429s as capacity: they don't count toward a breaker.

**Reading.** They still don't count, and this package doesn't page on them. Whether a run of 429s that delays inbound calls should page is the integrator's call (alerting, W1-OPS); `vendor_health` holds the samples for it.

### Q17. Should outbound routes have breakers of their own? (for the integrator)

**Design.** 7.3 keys breakers by adapter and account. Outbound routes (OUT-A and OUT-B) aren't adapters.

**Reading.** Not in this package: `BreakerState` offers only `orgAccountOpen`. A breaker per outbound route needs a contract change, to be decided when W2-DIAL's brief is written.

