# packages/observability: questions

What the design and the brief leave open, and the reading taken (AGENTS.md rule 9). The brief's own readings are docs/briefs/QUESTIONS.md Q30 to Q37; these are the questions below them.

### Q1. How exactly does the metric store hold a minute?

**Design.** 13.4 sets the SLOs over a month; docs/briefs QUESTIONS.md Q30 says one row per minute, metric and attribute set, insert-only, rolled up into hours after a few days and kept 13 months.

**Reading.** `observability_metric_points` holds a counter's sum in `value`, and a histogram's count in `value`, its sum in `sum` and its count per bucket in `buckets`, on the catalog's boundaries. A row's `period_start` is the start of the minute its export closed in, UTC; a copy exporting twice in one minute writes two rows, which readers add up. Minute rows older than 4 days (longer than the slowest burn window, 3 days) are rolled into hour rows by the hourly job `observability.roll_up`, in the same transaction that deletes them, and hour rows are kept 396 days. A window counts an hour row whole in the hour it starts. Data points with nothing in them are not written. A histogram whose boundaries differ from the catalog's, which would make a latency SLO's share wrong, is not written: the exporter logs `observability.metric_shape_mismatch` once per metric (the digest lists it). A failed insert loses that minute of that copy and logs `observability.store_export_failed`; it is not retried, so a database outage can't pile exports up in memory.

### Q2. Does the parser get the OTLP export?

**Design.** docs/briefs QUESTIONS.md Q30: "The parser role has no database and records no SLO metric, so it gets the OTLP export alone." 7.7: the parser holds no secrets, and packages/parser's test lists every variable the parser role may read (`LOG_LEVEL`, `VOICE_VERSION`).

**Reading.** The OTLP settings usually carry the monitoring provider's token (`OTEL_EXPORTER_OTLP_HEADERS`), so declaring them for the parser would give it a secret, and packages/parser's test fails on any new parser variable. `env.ts` declares them for the edge and the runner only. `startTelemetry` works in the parser role (context manager and spans, no store), and sends by OTLP only if the variables are in its environment anyway. Whether the parser should export, and with what kind of token, is for Yuri and the integrator (who owns packages/parser's list). Conservative until then: the parser exports nothing.

### Q3. How is the log tap's count recorded?

**Design.** docs/briefs QUESTIONS.md Q37: count warning and error lines by message, a bounded number of distinct messages per process, the rest as `other`, into a metric of W1-OPS's own. packages/core's `countMetric` keeps a `code` attribute only when it matches `METRIC_CODE_PATTERN`, which refuses spaces, and many log messages have them.

**Reading.** `voice.log.lines` is recorded through the OpenTelemetry API directly, with its spec in `src/metrics.ts`, so a message keeps its text. The tap bounds it itself: 200 distinct messages per process, each cut to 120 characters; past the bound, `other`. A line that isn't a logger's JSON object, or has no message, counts as `other` when its level is warn or error. Only the level and the message are kept, never the line's fields.

### Q4. How does one runner copy at a time evaluate?

**Design.** docs/briefs QUESTIONS.md Q31: the evaluator runs on a timer in the runner copies, one at a time (a lease row or an advisory lock), not as a pg-boss job.

**Reading.** A lease row (`observability_evaluator`, one row): each copy tries every minute to take or renew it in one statement; the holder keeps it while it runs, and another copy takes it once `lease_expires_at` (150 s after the holder's last run) has passed. A copy that stops gives the lease up at once. An advisory lock was not used: a session lock lives on one pooled connection, and a transaction lock would hold a transaction open while pages are mailed, which pins the cluster's xmin (packages/events). The row also keeps `first_run_at`, when any evaluator first ran on this database: a switch with no report fires once that is older than its `staleAfterMs`, so a fresh deploy doesn't page at once and a fresh database still pages for a switch that never reports (the 26-hour ones included).

### Q5. When does an alert fire and resolve, and what do its pages say?

**Design.** 13.4: pages go to a person only when callers are affected. docs/briefs QUESTIONS.md Q31, Q34: a page when an alert fires and when it resolves, under a subject that stays the same for one alert, naming the runbook; it resolves after its condition has been false for 5 minutes in a row.

**Reading.** An alert key per condition (`switch:<name>`; later `burn:<slo>:…`, `probe:…`, `log:…`). It fires on the first run its condition is true; a true condition while it fires keeps it firing and updates its summary, with no new page; it resolves after 5 minutes of false runs in a row (`RESOLVE_AFTER_MS`), and a condition the rule no longer names (a switch turned off) counts as false. The subject is `[DevResponse Voice] <key>`, the body starts `FIRING since …` or `RESOLVED at …`, then the summary (codes, names, counts and times only), the runbook path and the rule. The mail's idempotency key is the alert, its firing time and the kind, so a retried page isn't sent twice where the mailer supports it. A page that fails stays owed and is retried each minute; while any page is owed, or a rule failed, the heartbeat URL isn't requested, so the paging tool pages on its own. With `OBSERVABILITY_PAGE_EMAILS` unset, pages are off and owed, and the heartbeat stops while an alert fires.

### Q6. When does the evaluator report wal_archive and job_queue?

**Design.** docs/briefs QUESTIONS.md Q36.

**Reading.** As Q36 says, on the evaluator's timer by the copy holding the lease. `job_queue`: a queue with nothing ready counts 0; a queue with ready jobs and pg-boss's null counts as unmeasured; the report is the largest measured age, and nothing is reported while no queue was measured (the switch then goes stale and pages after 5 minutes, which is conservative). `wal_archive`: nothing is reported while `pg_stat_archiver.last_archived_time` is null (the database never archived), so an environment without archiving must list it in `OBSERVABILITY_SWITCHES_OFF`, or it pages.
