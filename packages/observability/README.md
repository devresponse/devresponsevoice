# packages/observability

`@devresponse/voice-observability` (W1-OPS; design 13.4, 7.1 "Monitoring"; docs/briefs/W1-OPS.md): the OpenTelemetry SDK with Voice's own store of the SLO metrics and an optional OTLP export, `GET /v1/ops/slos`, the log tap, and the evaluator of the dead man's switches and the page rules, with pages by email and a heartbeat. The probe calls, API checks, burn-rate and log rules and the digest follow in later pull requests of the same work package.

| Path | What |
| --- | --- |
| `src/telemetry.ts` | `startTelemetry`: the context manager, tracer and meter providers for one process, with the metric store reader on the edge and the runner and the OTLP export when configured |
| `src/store.ts` | `MetricStoreExporter` (minute rows, insert-only, delta), `readSeries` (totals over a window), `rollUpMetricStore` (minutes into hours, 13 months kept) |
| `src/slos.ts` | `sloEvents`, `sloReport` and `currentSlos`: 13.4's SLOs from the store, over the calendar month in UTC |
| `src/evaluator.ts` | `startEvaluator`: every minute, in one runner copy at a time (a lease row), reports `job_queue` and `wal_archive`, applies the page rules, sends the pages owed, then requests the heartbeat URL |
| `src/rules.ts` | The alert rules as code: `PAGE_RULES`, each with its source, delivery and runbook; `switchCondition` |
| `src/alerts.ts` | Alert states (`observability_alerts`), the pages owed and their mail |
| `src/switches.ts` | The two switches W1-OPS reports: `job_queue` from `jobs.metrics()`, `wal_archive` from `pg_stat_archiver` |
| `src/log-tap.ts` | `createLogTap`: a logger `write` that counts warning and error lines by message (`voice.log.lines`) |
| `src/metrics.ts` | W1-OPS's own metrics |
| `src/routes.ts` | `GET /v1/ops/slos` |
| `src/jobs.ts` | `observability.roll_up`, hourly |
| `src/env.ts` | The OTLP settings (all optional) |
| `migrations/` | `observability_metric_points`, `observability_evaluator` (the lease) and `observability_alerts`, all platform tables |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What the server wires

The integrator wires these in `apps/server` (`main.ts`, `compose.ts`); until then the tests start them.

```ts
import { createLogTap, startTelemetry } from '@devresponse/voice-observability';

// Each role, first thing: one tap, given to every logger the process makes.
const tap = createLogTap();
const logger = createLogger({ level, bindings: { role }, write: tap.write });

// Edge and runner pass the database; the parser passes none (no store, QUESTIONS.md Q2).
const telemetry = startTelemetry({ role, version: VOICE_VERSION, logger, db });
// Runner only, after its services are built: every copy starts one; the lease keeps the work to one copy.
const evaluator = startEvaluator({ services });

// … on shutdown: the evaluator first, then, after the work has stopped, telemetry, so the last minute
// reaches the store.
await evaluator.stop();
await telemetry.stop();
```

The evaluator needs `domain(services, 'failover')` for pages (W1-FAIL's `withFailover('email', …)`) and `services.jobs.metrics()` for `job_queue`.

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

The OTLP names are the SDK's standard ones, which it reads itself: changing the monitoring provider stays configuration (7.1). Nothing in Voice reads the provider back.

## The metric store

Each edge and runner copy exports every minute, with delta temporality, into `observability_metric_points`: a row per metric and attribute set, a counter as its sum and a histogram as its count per bucket on the catalog's boundaries (`LATENCY_BOUNDARIES_MS`). Rows are only inserted, so copies writing the same minute never lose each other's counts. `observability.roll_up` folds minutes older than 4 days into hours and deletes hours older than 13 months. `/v1/ops/slos` and the burn-rate rules read only this store (docs/briefs QUESTIONS.md Q30).

## The evaluator and the pages

13.4 pages a person only when callers are affected. The evaluator runs on a timer in each runner copy, one copy at a time, not as a pg-boss job: the queue's age is one of the switches it watches (docs/briefs QUESTIONS.md Q31, Q36). Each run it reports `job_queue` and `wal_archive`, reads every dead man's switch, applies each page rule in `src/rules.ts`, keeps each alert's state, and mails the pages owed through `withFailover('email', …)`, so the fallback mailer carries them when the first is down. A page goes out when an alert fires and when it resolves (after 5 quiet minutes), under the subject `[DevResponse Voice] <key>`, naming its runbook in `docs/runbooks/`. Then, if every rule ran and every page went out, it requests `OBSERVABILITY_HEARTBEAT_URL`, so the paging tool's own check pages when Voice can't evaluate or send (QUESTIONS.md Q4 to Q6).

## GET /v1/ops/slos

One entry per SLO of the contracts' `SLOS`, in 13.4's order, over the calendar month so far in UTC: `actual` is the share of good events among those counted, `error_budget_remaining` is one minus the bad events over the budget (`1 - target` of the counted events), between 0 and 1. Both are null while nothing has been counted this month. Probe calls count like any call (docs/briefs QUESTIONS.md Q35).

## Testing

`bun test packages/observability` and `node toolchain/testing/src/run-node.ts packages/observability`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing").
