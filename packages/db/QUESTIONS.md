# Questions: F2, packages/db

Questions the design didn't answer while building `packages/db` and the schema spec, with the reading chosen (AGENTS.md rule 9). Each is the most conservative reading found. The integrator or Yuri can overrule any of them.

## Q1. Which database roles, and how does work outside an organization run?

**Design.** 12: "Forced row-level security; `SET LOCAL` per transaction; separate database roles". The F2 card names `withOrg(tx, orgId)` and "roles". Operator routes, cross-organization jobs, vendor bindings and operator events run outside any organization.

**Reading.** Two `NOLOGIN` roles. `voice_app` runs an organization's work and sees its rows only; `voice_platform` runs everything else and sees every row through a policy of its own, not `BYPASSRLS`, which only a superuser can grant. The service logs in as the database's user and switches role per transaction (`set_config('role', …, true)`), with `voice.org_id` set the same way, so both end with the transaction and a superuser connection still runs under the policies. `withPlatform` is added beside `withOrg`, with its own opaque `PlatformTransaction`, which W1-EVT can use for operator events (contracts `EventSink`). `withOrg` takes the Kysely instance, not a transaction: it opens the transaction itself, as contracts Q24 says.

## Q2. Which tables have a nullable `org_id`, and which have none?

**Design.** 8: "Every organization table has `org_id`". Some rows belong to no organization: the operator's trunk, operator events (contracts: `org_id` null), `/v1/ops` calls that name none, and vendor bindings and health.

**Reading.** `trunks`, `events` and `audit_log` take a nullable `org_id`: an organization sees its own rows, and only the platform sees the rows with null. `vendor_bindings` and `vendor_health` are platform tables that `voice_app` can't reach at all; `vendor_health.org_id` names an organization's own account but isn't used for isolation. `voice_migrations` is reached by no service role.

## Q3. Does `vendor_health` hold samples or breaker state?

**Design.** 8: "Health is keyed by adapter and account, and includes probe results". Contracts: `HealthSample` is "one adapter call's outcome, as `vendor_health` records it".

**Reading.** Samples, one row per outcome, indexed by dependency, adapter and account, as the contract says. W1-FAIL computes its breakers from them and keeps any breaker state in a table of its own, which it may add without a change request. Rows need a purge (W1-FAIL's), granted to `voice_platform`.

## Q4. Which columns does the spec add to design 8's key columns?

**Design.** 8 lists key columns only; the card asks for every column.

**Reading.** Columns the design implies elsewhere, each marked in SCHEMA.md:

- `orgs`: `operator_suspended_at` (10.4 `POST /v1/ops/orgs/{id}/suspend`), `kit_status`, `kit_status_at` and `kit_synced_at` (6.4: the 5-minute sync suspends on an explicit `suspended` or `deleted` and alerts after 30 minutes of failed reads; a deleted organization's purge counts from `kit_status_at`). Retention: `recording_retention_days` and `transcript_retention_days`, null for the defaults; usage, ledger and invoices (7 years), consents (in use plus 3 years) and do-not-call (1 year "regardless") are not settable by an organization. `safety_net_mode` defaults to `voicemail`, and `forward` needs a backup number.
- `agents`: `name`, `greeting_upload_id` (10.9 greeting uploads) and `deleted_at`, because `calls` keeps referring to an agent.
- `phone_numbers`: `agent_id` (which agent answers) and `credential_id` (the account that holds the number: texts go out through it, review items 64 and 65).
- `trunks`: `disaster_recovery_url` (contracts `TrunkSpec`, Q8).
- `calls`: `agent_id`, `phone_number_id`, `started_at`, and `from_number`/`to_number` for 8's `from` and `to`, which are reserved words.
- `call_attempt_legs`: `seq`, `failure_kind`, `engine_call_id`, `carrier_call_id`, `started_at` and `ended_at`. The leg's credential is nullable, for a route that failed (`config`) before using one.
- `audit_log`: `actor`, `actor_source`, `act_as`, `method`, `route`, `target_id`, `status` and `request_id`.

Nothing is added for a question the review of 5 December 2026 left open (QUESTIONS.md Q4 at the root).

## Q5. What does the migration runner refuse?

**Design.** The card asks for "the migration runner with per-package discovery"; AGENTS.md rule 5 names the files.

**Reading.** It refuses to start, applying nothing, when an applied file changed (by SHA-256) or disappeared, or when a new file sorts before one already applied, which happens when branches merge out of time order: the fix is to rename the unapplied file (runbook). Two files with the same 14-digit time are refused, so the order is never decided by package name. Each file runs in its own transaction unless its first line is `-- voice:no-transaction`. An advisory lock lets two processes start at once.

## Q6. How does the harness cope with Node running top-level hooks together?

**Design.** Tests run on Bun and Node 24 with the same file.

**Reading.** On Node 24, `node:test` starts a file's top-level `before` hooks without waiting for the one before, unlike Bun. `useTestDatabase()` therefore has `ready()`, which a file's own `beforeAll` awaits first, and `seedOrg` and `driver` wait for it themselves. Worth a note in `toolchain/testing` (F1); this pull request doesn't change that folder.

**Resolved (8 December 2026, integrator).** `toolchain/testing` now chains a file's top-level `beforeAll` hooks on Node, so they run one after another in the order they were registered on both runtimes (`toolchain/testing/README.md`, "Where the runtimes differ"). `ready()` stays and does no harm; a file's own `beforeAll` no longer needs to await it first.

## Q7. Where does the termination password live?

**Design.** Open in contracts Q9: an encrypted column on `trunks` (a change request to F2) or a W1-CRED table.

**Reading.** Not added. Whichever package the integrator names adds it then.

**Settled** (briefs QUESTIONS.md Q7; contracts Q244): W1-CRED's own table `termination_credentials`, reached through `TerminationSecrets`. The spec lists it.

## Q8. `events.id`: bigserial or identity?

**Design.** 8: "id (bigserial)".

**Reading.** `bigint GENERATED ALWAYS AS IDENTITY`: the same 64-bit sequence, with no separate grant on the sequence for `voice_app`. The same for `usage`, `audit_log` and `vendor_health`.

## Q9. Are call statuses and outcomes listed in the schema?

**Design.** 8 names `status` and `outcome` without values; contracts treat them as the owning domain's codes (`DomainCode`).

**Reading.** Checked as lower snake_case codes, not listed, so W1-SETUP, W1-RUN and W2-DIAL settle the vocabulary without a change to F2's table. The same for `call_commands.kind` and `status`. Closed lists from the design or contracts are checked as lists (`direction`, `speaker`, `usage.kind`, `paid_by`, `failure_class`, deletion subjects and statuses).

## Q10. Foreign keys to tables other packages create later

**Design.** F2 creates the shared tables first; `call_tasks` (W2-TASK) and `uploads` (W1-UPL) come later.

**Reading.** `calls.task_id` and `agents.greeting_upload_id` have no foreign key, because their tables don't exist when F2's migration runs. The owner may add one in its own migration by change request to F2. `deletions` and `audit_log` have no foreign key to `orgs` on purpose: their records outlive an organization's purge.

## Q11. Does the harness apply every package's migrations?

**Design.** "test harness with a fresh database per test file".

**Reading.** Yes, every package's, so a domain suite sees the shared tables and its own. A test can pass `migrations` to apply fewer. Extensions a package needs, such as pgvector for `kb_vectors`, are created by that package's own migration (`CREATE EXTENSION IF NOT EXISTS vector`).

## Q12. How does the spec keep up with the tables and columns owner packages add?

**Design.** 20.3.2 and AGENTS.md rule 5: a package may add tables and columns in its own migrations; the spec is what owners build from.

**Reading.** The integrator adopts what an owner built, once its pull request is reviewed and merged, and each note names the owner's question that records why. `bun run spec:drift` lists the tables and columns a migrated database has that the spec lacks or describes differently. It is not a CI check: a builder adding a table of its own would otherwise fail on a file it may not change. F2's own tables stay checked exactly by `test/schema.test.ts`. On 9 December the integrator brought in the Wave 1 tables of W1-CRED, W1-FAIL, W1-API, W1-KNOW, W1-APPT and W1-LIM, and `staff`, which design 8 now lists.
