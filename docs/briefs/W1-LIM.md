# W1-LIM: Managed plans and limits

Wave 1. Ready: Wave 0 is merged, Check 0 passed, and the managed terms the operator's API reads are in the contracts (#56). Card: design section 20.5. One part waits for Yuri: the job that opens each organization's next cycle (below).

```text
You are building work package W1-LIM "Managed plans and limits" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-lim-limits, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-LIM reads" in docs/briefs/W1-LIM.md; and
design sections 14.1, 14.3 ("Call limit"), 14.4 ("What counts") and 14.5, and the "Billing rating"
row of 16, in docs/design/devresponse-voice-design.md. Read nothing else of the design unless a
question forces you to.
You own: packages/billing-limits/. Write nowhere else. Need a contract change? Open a contract
change request.
Build: billing_accounts and billing_periods for managed plans, with each account's call limit;
counters from usage; the inbound and outbound checks; 5-minute outbound reservations (used in
Wave 2); wrap-up warning; allowance events and emails; /v1/ops/billing/accounts/{org}/managed (put and
delete). Your BillingLimits passes billingLimitsContract, on Bun and Node 24.
Done when: the rating-rule tests in section 16 that apply to counters pass, plus the definition of
done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in packages/billing-limits/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-LIM reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs ("Contract suites") |
| `src/domains/billing-limits.ts` | `BillingLimits` (effect, counters, checkInbound, reserveOutbound, clock, countCall, checkUse, rollCycle, countTextSegments, managedTerms, changeManagedTerms) and everything they take and return. Its header says who calls each method and how the spending cap works |
| `billingLimitsContract` in `src/suites/billing-limits.ts`, with `src/suites/instance.ts` | The suite you pass and its driver (`BillingLimitsDriver`, a `TransactionDriver`): two of its tests reserve at the same time, each in its own transaction, to test your own lock (Q117, Q127) |
| `src/fakes/billing-limits.ts` and `test/billing-limits.test.ts` | `FakeBillingLimits` passing the suite, and a driver to copy from |
| `BillingAccountState` in `src/vendors/billing-provider.ts` | The account states of the 14.5 table |
| `billing.allowance_80`, `billing.allowance_exhausted` and `billing.cap_reached` in `src/events.ts`, with `EventSink`; `FakeEventSink` in `src/fakes/events.ts` | The allowance and cap events you emit (Q35) |
| `src/domains/people.ts` and `src/fakes/people.ts`; `src/vendors/mailer.ts` and `src/fakes/mailer.ts` | Whom the emails go to, `PeopleDirectory.list(orgId, 'billing_managers')` (Q209, Q243), and the mailer they go through |
| `BILLING_LIMITS`, `BILLING_METERING`, `OUTBOUND_CAPS`, `OUTBOUND_DIALING.RESERVED_SECONDS`, `CALL_TIMING.NO_MINUTES_WRAP_UP_MS` and `PLAN_CALL_LIMIT_SECONDS` in `src/constants.ts` | Every number the limits use. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q15, Q18, Q35, Q117, Q118, Q126 to Q130, Q157 to Q159, Q193, Q196, Q209, Q235 to Q237, Q243, Q253 and Q255 | The readings the suite tests: billing shapes (Q15), a callback held for the staff (Q18), billing events (Q35), the feature check and the outbound share (Q117, Q118), reservations, the clock with several calls, managed overage, texts on an organization's own carrier account and the spending cap (Q126 to Q130), next times, free calls and roll-over (Q157 to Q159), tasks during a pause (Q193), the call limit (Q196), the people to email (Q209, Q243), a canceled plan's paid period (Q235), the next cycle (Q236), texts and transfers past the allowance (Q237), the operator's managed terms and accounts opened lazily (Q253), and what suspends an organization (Q255) |

## Notes for this repository as it is today

- **The folder doesn't exist yet.** `packages/billing-limits/` is `@devresponse/voice-billing-limits`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. Every method runs in the organization's transaction it is given (`OrgTransaction`), and reads and moves only that organization's rows.
- **The tables are yours.** `billing_accounts` and `billing_periods` are listed in `packages/db/SCHEMA.md` with W1-LIM as their owner, with every column (`call_limit_seconds` and `paid_until` included); your own migrations create them with `voice_org_table(...)`. CI refuses a migration that sorts before or with the latest one on `main` (AGENTS.md rule 5).
- **The routes.** `putManagedAccount` (`PUT /v1/ops/billing/accounts/{org}/managed`) and `deleteManagedAccount` (`DELETE`, after which Free limits apply) are declared in `packages/api-kit/src/catalog/ops/billing.ts`; the put's body is `ManagedAccountPutSchema`: allowances and an optional call limit, 30 minutes when left out. Pass the catalog's own route objects to `createRouter` in your `src/routes.ts`. W1-OPS's operator screen calls them (Q196). The other operator billing routes there are W4-BAPI's.
- **The operator's organization routes read you.** W1-API's `GET` and `PATCH /v1/ops/orgs/{id}` show and change a managed account's allowances and the outbound switch through `managedTerms` and `changeManagedTerms` (Q253), and its number routes read the `phoneNumbers` allowance from them. An organization the operator has just enabled has no account: every method treats it as `free`, its first cycle starting when the service first reads it, as `FakeBillingLimits` does, so enabling an organization opens nothing (Q253).
- **Suspension.** `effect().suspended` is true while the operator has suspended the organization or the kit's last explicit answer was `suspended` or `deleted` (Q255). Read both from the organization's own `orgs` row (`operator_suspended_at`, `kit_status`) in the transaction you are given; W1-API writes them, and no package but W1-API reads the kit.
- **Who calls you.** Call setup checks inbound calls and reads the clock (W1-SETUP); the runner warns before the minutes run out and counts a call's usage when it is final (W1-RUN); a transfer and a texted code check `checkUse` first (`CallCommands.transferCall` and `CallerVerification`; Q237); the carrier webhook's text-status handler counts text segments; and the dialer reserves outbound minutes in Wave 2. Each passes its own transaction. Export your implementation so the integrator can wire it.
- **The next cycle waits for Yuri.** `rollCycle` is in the interface and the suite tests it: build it. Something must call it for every organization when a cycle ends, or an organization stays refused forever after its first month (Q236). The reading is a job of yours that does so until Wave 4's `billing.closeCycle` exists, but adding that job to your card is a design change Yuri hasn't approved yet (review defect 38). Build the job in `src/jobs.ts` as its own small piece, with its own test, and say in the pull request that it waits for that approval: the integrator merges it once Yuri approves, or asks you to take it out.
- **Events and emails.** The three events go through the `EventSink` W1-EVT builds this wave, in the same transaction as the change that causes them (`FakeEventSink` in tests). The emails go to `PeopleDirectory.list(orgId, 'billing_managers')`, which W1-API builds this wave, through the email adapter, from a job, never inside the organization's transaction. The list may be empty: the operator is alerted instead (the domain file's header; Q209). A `PeopleLookupError` means retry later, never "nobody to tell". Use `FakePeopleDirectory` and `FakeMailer` in tests, and reach the mailer through the adapter lookup or W1-FAIL's `withFailover`, never by naming a vendor.
- **Choices left to you.** Which `free` reason `countCall` gives when several apply (Q158; the fake gives rejected, then unanswered, then under 10 seconds). Record your choice.
- **Open for Yuri, build to the reading.** Texts and transfers past what the account can pay for are refused (Q237, review item 94). The 7-day past-due grace waits for 14.10 (contracts open item, Q68).
- **The section 16 tests.** "Billing rating" lists the 10-second floor, rounding per cycle, the shared allowance and the 50% outbound share, own-key seconds, a key failing mid-cycle, a plan change mid-cycle, cap reached and credits. Write a table-driven test for each one that applies to your counters, and list in the pull request any you leave to Wave 4's ledger, with the reason.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"), since the suite's concurrent reservations need real transactions. Add the two-organization isolation test AGENTS.md asks for.
- **Services.** Your routes read the database, the jobs, the clock and the logger from `services(c)`, and your jobs from `jobServices(job)`; another package's service comes from `domain(services, key)`, such as `people` for the emails and `events` for the events (packages/api-kit README, "Reaching the database and other services"). Never open a database pool, a connection or an adapter lookup, and keep no module-level configuration. Export a factory for your `BillingLimits` (the domain key `limits`), which the integrator wires for call setup, the runner, the tools, the dialer and W1-API. Tests build a `Services` object from the fakes, with `FakeNotifications` from `@devresponse/voice-db`.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build any made-up key or token at run time from short parts.
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. The limits come from the constants, so you shouldn't need one; if you do, keep it optional.
