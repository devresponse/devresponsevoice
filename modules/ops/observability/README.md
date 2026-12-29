# modules/ops/observability

`@devresponse/voice-observability` (W1-OPS; design 13.4, 7.1 "Monitoring"; docs/briefs/W1-OPS.md): the OpenTelemetry SDK with Voice's own store of the SLO metrics and an optional OTLP export, `GET /v1/ops/slos`, the log tap, and the evaluator of the dead man's switches and the page rules, with pages by email and a heartbeat; the synthetic probe calls, the API checks and `GET /v1/ops/probes`. The daily digest by email, and the runbook template and index in `docs/runbooks/` ([index](../../../docs/runbooks/README.md)).

| Path | What |
| --- | --- |
| `src/telemetry.ts` | `startTelemetry`: the context manager, tracer and meter providers for one process, with the metric store reader on the edge and the runner and the OTLP export when configured |
| `src/store.ts` | `MetricStoreExporter` (minute rows, insert-only, delta), `readSeries` (totals over a window), `rollUpMetricStore` (minutes into hours, 13 months kept) |
| `src/slos.ts` | `sloEvents`, `sloReport` and `currentSlos`: 13.4's SLOs from the store, over the calendar month in UTC |
| `src/evaluator.ts` | `startEvaluator`: every minute, in one runner copy at a time (a lease row), reports `job_queue` and `wal_archive`, applies the page rules, sends the pages owed, then requests the heartbeat URL |
| `src/rules.ts` | The alert rules as code: `PAGE_RULES`, each with its source, delivery and runbook; `switchCondition`; the dead man's switch and probe rules |
| `src/burn.ts` | SLO burn rates and the fast-burn page rule (`BURN_ALERTS`) |
| `src/digest.ts` | `collectDigest`, `digestMail`, `sendDigest`: the daily digest |
| `src/log-lines.ts` | The log lines watched by message (`PAGED_LOG_LINES`, `DIGEST_LOG_LINES`), which the log tap always counts |
| `src/volume.ts` | The database volume's page at 80% and the digest's line about it |
| `src/signals.ts` | The safety net taking calls, and the operator log lines that page (`PAGED_LOG_LINES`) |
| `src/alerts.ts` | Alert states (`ops.alerts`), the pages owed and their mail |
| `src/probes.ts` | `runProbe`: one probe call on the active carrier to the test organization, checked against Voice's `calls.calls` and `calls.turns` rows (read as the calls module), recorded as health samples and in `ops.probes`; `readProbes` |
| `src/api-checks.ts` | `runApiChecks`: `check()` on every Ready and Live adapter, recorded as health samples |
| `src/switches.ts` | The two switches W1-OPS reports: `job_queue` from `jobs.metrics()`, `wal_archive` from `pg_stat_archiver` |
| `src/log-tap.ts` | `createLogTap`: a logger `write` that counts warning and error lines by message (`voice.log.lines`) |
| `src/metrics.ts` | W1-OPS's own metrics |
| `src/routes.ts` | `GET /v1/ops/slos`, `GET /v1/ops/probes` |
| `src/jobs.ts` | `observability.roll_up` (hourly), `observability.api_checks` (every minute), `observability.probe_call` (every 5 minutes), `observability.digest` (daily, 12:00 UTC) |
| `src/env.ts` | The settings (all optional) |
| `src/tables.ts` | `ops.metric_points`, `ops.alert_evaluator` (the lease), `ops.alerts` and `ops.probes`, all platform tables (db/migrations/20261229000900_ops_baseline.sql), and `scoped`/`platform`, which run each query as the ops module |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What the server wires

`apps/server` wires these (`main.ts`, `compose.ts`):

- **The log tap:** `main.ts` makes one `createLogTap()` and gives its `write` to the edge's and the runner's loggers.
- **Telemetry:** `compose.ts` starts `startTelemetry({ role, version, logger, db })` first in `start()`, before any work, and stops it last, before the database closes, so the last minute reaches the store.
- **The evaluator:** in the runner only, `startEvaluator({ services })` starts after the jobs and the heartbeat, and stops first. Every runner copy starts one; the lease keeps the work to one copy.
- **The parser** gets neither the tap nor telemetry (apps/server QUESTIONS.md Q10; QUESTIONS.md Q2 here).
- **Switching off:** the `ComposeOptions` flag `observability` (default true) turns telemetry and the evaluator off, for tests.
- **Settings for checks:** `apps/server/check-env.json` sets `OBSERVABILITY_SWITCHES_OFF=wal_archive,backups` for the smoke and image checks.

The evaluator needs `domain(services, 'failover')` for pages (W1-FAIL's `withFailover('email', …)`) and `services.jobs.metrics()` for `job_queue`. The jobs are discovered from `src/jobs.ts`; the API checks need `domain(services, 'health')` (W1-FAIL's HealthRecorder) and `domain(services, 'credentials')` (W1-CRED, for the platform's default credentials), and the probe calls `domain(services, 'health')`.

Start telemetry before the work starts: core's `countMetric` and `recordDuration` are no-ops until a meter provider is registered, and `withSpan` until a tracer provider is.

## Settings

| Variable | Roles | What |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | edge, runner | The monitoring provider's OTLP/HTTP base URL. Set, metrics and traces also go there; unset, they stay in Voice. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | edge, runner | Full URLs, when one differs from the base URL's. |
| `OTEL_EXPORTER_OTLP_HEADERS` | edge, runner | Headers for every export, usually the provider's token. A secret: only in the hosting platform's secret store. |
| `OBSERVABILITY_PAGE_EMAILS` | edge, runner | Where pages go, comma separated: the paging tool's email address once there is one, the on-call person's until then. Unset: pages are off, owed, and the heartbeat stops while an alert fires. |
| `OBSERVABILITY_DIGEST_EMAILS` | edge, runner | Where the daily digest goes. Unset: no digest. |
| `OBSERVABILITY_HEARTBEAT_URL` | edge, runner | https only; requested after each evaluator run in which every page went out. It can carry a token: a secret, never logged. |
| `OBSERVABILITY_SWITCHES_OFF` | edge, runner | Dead man's switches this environment doesn't run, comma separated: `wal_archive,backups` locally, in CI and on a staging without backups. |
| `OBSERVABILITY_PROBE_ORG_ID`, `OBSERVABILITY_PROBE_FROM`, `OBSERVABILITY_PROBE_TO`, `OBSERVABILITY_PROBE_PASSPHRASE` | edge, runner | The probe calls' test organization, the number they call from and to (E.164), and the passphrase its knowledge document holds (letters, digits and spaces). Probe calls are off until all four are set ([docs/runbooks/probe-failed.md](../../../docs/runbooks/probe-failed.md), "Setting up the probes"). |

The OTLP names are the SDK's standard ones, which it reads itself: changing the monitoring provider stays configuration (7.1). Nothing in Voice reads the provider back.

## The metric store

Each edge and runner copy exports every minute, with delta temporality, into `ops.metric_points`: a row per metric and attribute set, a counter as its sum and a histogram as its count per bucket on the catalog's boundaries (`LATENCY_BOUNDARIES_MS`). Rows are only inserted, so copies writing the same minute never lose each other's counts. `observability.roll_up` folds minutes older than 4 days into hours and deletes hours older than 13 months. `/v1/ops/slos` and the burn-rate rules read only this store (docs/briefs QUESTIONS.md Q30).

## The evaluator and the pages

13.4 pages a person only when callers are affected. The evaluator runs on a timer in each runner copy, one copy at a time, not as a pg-boss job: the queue's age is one of the switches it watches (docs/briefs QUESTIONS.md Q31, Q36). Each run it reports `job_queue` and `wal_archive`, reads every dead man's switch, applies each page rule in `src/rules.ts`, keeps each alert's state, and mails the pages owed through `withFailover('email', …)`, so the fallback mailer carries them when the first is down. A page goes out when an alert fires and when it resolves (after 5 quiet minutes), under the subject `[DevResponse Voice] <key>`, naming its runbook in `docs/runbooks/`. Then, if every rule ran and every page went out, it requests `OBSERVABILITY_HEARTBEAT_URL`, so the paging tool's own check pages when Voice can't evaluate or send (QUESTIONS.md Q4 to Q6).

## Probe calls and API checks

13.4 "Detection". Every minute, `observability.api_checks` runs `check()` on every adapter some dependency binds at Ready or Live, the voice engines and carriers with the platform's default credential, and records each outcome as a health sample with `probe: true` on the platform account; Coded adapters aren't checked. Every 5 minutes, `observability.probe_call` places a real call from the test number to the test organization on the active carrier, with a script of about 30 seconds (greeting pause, "What is the probe passphrase?", answer pause, goodbye). Once the carrier reports it over, the probe reads the test organization's `calls.calls` and `calls.turns` rows (read as the calls module) and checks that the call reached Voice, the agent spoke first, its answer holds the passphrase (only the knowledge search tool can give it), and Voice recorded the end. A probe the carrier didn't place or nobody answered records a failed `carrier` sample; one that failed a check after that records a failed `voice.inbound` sample on its engine; a pass records passing samples on both. Three failed in a row open the platform account's breaker (7.3); two failed in a row page (`probe_failed`). Each probe is kept 30 days in `ops.probes` (QUESTIONS.md Q7, Q8; docs/briefs QUESTIONS.md Q32, Q33).

Probes of the Ready fallback engines, hourly in 13.4, wait for one to exist (phase 3).

## GET /v1/ops/probes

The probe calls of the last 24 hours, newest first: engine, carrier, `ok`, the first check that failed (`failure`), the greeting's latency and the time placed.

## What pages

| Rule | Fires when | Runbook |
| --- | --- | --- |
| `dead_mans_switch` | a switch's report is stale, or past its age | `docs/runbooks/dead-mans-switches.md` |
| `probe_failed` | the two newest probe calls on an engine and carrier failed | `docs/runbooks/probe-failed.md` |
| `slo_fast_burn` | an SLO burns at 14.4x over 1 h and 5 min, or 6x over 6 h and 30 min, with 3 bad events or more | `docs/runbooks/slo-fast-burn.md` |
| `safety_net_took_calls` | the safety net took a call in the last 10 minutes (not for limits), or W1-SAFE logged calls for numbers Voice doesn't hold | `docs/runbooks/safety-net-took-calls.md` |
| `breaker_could_not_move` | W1-FAIL logged a breaker whose new work couldn't move, in the last 10 minutes | `docs/runbooks/breaker-could-not-move.md` |
| `database_volume` | the newest report of the `postgres` volume (no older than an hour, with a size) is at 80% of its size or more | `infra/runbook.md#the-database-is-full-134` |
| `do_not_call_unknown_key` | W2-CONS's nightly purge logged do-not-call rows under a key no longer configured, in the last 25 hours | `docs/runbooks/do-not-call-key-dropped.md` |

Each resolves after its condition has been false for 5 minutes in a row (QUESTIONS.md Q5, Q9).

## The daily digest

Everything that doesn't page goes to the daily digest (13.4), mailed at 12:00 UTC through `withFailover('email', …)` to `OBSERVABILITY_DIGEST_EMAILS`, one mail a day (its idempotency key is the date). Over the last 24 hours: the database volume's share of its size, or why it can't page (no size, no report, a stale one); each SLO this month and slow burns (1x over 3 days and 6 hours); probe calls placed and failed, by failure; failed API checks and rate limits from `ops.vendor_health`; vendor events from their log lines (breakers opened, automatic switches, credentials refused, calls the safety net took for limits); jobs failed for good and still kept, by queue; knowledge documents failed, by error code, across organizations (`knowledge.docs`, read as the knowledge module's platform role); every other warning and error line, by level and message (a paged one marked `(paged)`); and what is off for lack of a setting. A section that can't be read is listed under "Off" and the rest still go out (QUESTIONS.md Q10).

## GET /v1/ops/slos

One entry per SLO of the contracts' `SLOS`, in 13.4's order, over the calendar month so far in UTC: `actual` is the share of good events among those counted, `error_budget_remaining` is one minus the bad events over the budget (`1 - target` of the counted events), between 0 and 1. Both are null while nothing has been counted this month. Probe calls count like any call (docs/briefs QUESTIONS.md Q35).

## Testing

`bun test modules/ops/observability` and `node toolchain/testing/src/run-node.ts modules/ops/observability`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing").
