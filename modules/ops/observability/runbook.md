# Runbook: observability (W1-OPS)

## The SLOs look empty or too good

`GET /v1/ops/slos` reads only Voice's metric store. Null `actual` means nothing was counted this calendar month (UTC).

1. Check that each edge and runner copy started telemetry: its log holds `observability.telemetry_started` with `store: true`.
2. Look for `observability.store_export_failed` in the copies' logs: each is one lost minute of one copy, usually the database refusing or timing out.
3. Look for `observability.metric_shape_mismatch`: a histogram whose buckets aren't the catalog's is not stored, so its latency SLO counts nothing. This follows an SDK upgrade or a change to `LATENCY_BOUNDARIES_MS`; fix the code, the data of those minutes is gone.
4. Read the store directly, as the platform (`SET ROLE voice_ops_platform`): `select metric, sum(value) from ops.metric_points where period_start >= date_trunc('month', now() at time zone 'UTC') group by 1;`

## The store is growing too fast

Expected size: one row per minute per copy per metric and attribute set. Check that `observability.roll_up` runs hourly (`GET /v1/ops/jobs`); it rolls minutes older than 4 days into hours and deletes hours past 13 months. A new attribute value appearing as `other` in large numbers means a package records values the catalog doesn't list: fix the package, not the store.

## The OTLP export

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (and the token in `OTEL_EXPORTER_OTLP_HEADERS`, in the secret store) on the edge and the runner, then restart them. Removing the variables stops the export; nothing in Voice reads the provider, so its outage never affects pages or SLOs. The parser exports nothing (QUESTIONS.md Q2).

## Finding the lines behind a log count

The digest and the pages quote a log message and its count (`voice.log.lines`), never the lines. Search the host's logs (Railway's log view of the edge and runner services) for `"msg":"<the message>"` in the period named.

## Pages and the evaluator

Each alert's runbook is in `docs/runbooks/` ([index](../../../docs/runbooks/README.md)): a dead man's switch, a probe call failed twice in a row, an SLO's fast burn, the safety net taking calls, a breaker whose work couldn't move, and the heartbeat gone quiet. To see what fires now, as the platform (`SET ROLE voice_ops_platform`): `select key, firing, fired_at, summary from ops.alerts order by firing desc, fired_at desc;`. The evaluator's lease: `select * from ops.alert_evaluator;`.

Settings per environment: production sets `OBSERVABILITY_PAGE_EMAILS` and `OBSERVABILITY_HEARTBEAT_URL`; staging may page a different address; local runs and CI set `OBSERVABILITY_SWITCHES_OFF=wal_archive,backups`, and so does a staging without WAL archiving or backups. A switch left on where nothing reports it pages once the evaluator has run for its `staleAfterMs`.

## Probe calls and API checks

Probes off: `GET /v1/ops/probes` is empty and the runner logs nothing about them until all four `OBSERVABILITY_PROBE_*` settings are set; how to set up the test organization is in [docs/runbooks/probe-failed.md](../../../docs/runbooks/probe-failed.md). A probe skipped because the active carrier can't place probe calls logs `observability.probe_unsupported`. A failed probe logs `observability.probe_failed` with its failure code. An API check skipped for lack of a default credential logs `observability.api_check_no_credential` with the dependency and adapter. As the platform: `select placed_at, engine, carrier, ok, failure, latency_ms, call_id from ops.probes order by placed_at desc limit 20;`.

## A rule fires when it shouldn't, or stays quiet

The burn-rate, safety-net and log rules read only the metric store. Check what they read, as the platform (`SET ROLE voice_ops_platform`): `select period_start, metric, attributes, value from ops.metric_points where period_start > now() - interval '15 minutes' order by period_start desc;`. No rows at all: telemetry isn't exporting (see "The SLOs look empty or too good"). A log rule that never fires although the line is in the host's logs: the message changed in its package; `test/signals.test.ts` reads both packages' sources, so CI fails the pull request that changes one; check the copy in `PAGED_LOG_LINES` (`src/signals.ts`).

## The daily digest

No digest: `OBSERVABILITY_DIGEST_EMAILS` unset (`observability.digest_off` in the runner's log), or the job failed (`GET /v1/ops/jobs`, queue `observability.digest`; it retries 3 times, then waits for the next day). A section listed under "Off" as "could not be read" logs `observability.digest_section_failed` with the error. A failed run can be retried with `POST /v1/ops/jobs/{id}/retry` (packages/jobs runbook); the same day's mail isn't sent twice where the mailer keeps idempotency keys.
