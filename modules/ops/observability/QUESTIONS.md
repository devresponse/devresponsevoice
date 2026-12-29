# modules/ops/observability: questions

What the design and the brief leave open, and the reading taken (AGENTS.md rule 9). The brief's own readings are docs/briefs/QUESTIONS.md Q30 to Q37; these are the questions below them.

### Q1. How exactly does the metric store hold a minute?

**Design.** 13.4 sets the SLOs over a month; docs/briefs QUESTIONS.md Q30 says one row per minute, metric and attribute set, insert-only, rolled up into hours after a few days and kept 13 months.

**Reading.** `observability_metric_points` holds a counter's sum in `value`, and a histogram's count in `value`, its sum in `sum` and its count per bucket in `buckets`, on the catalog's boundaries. A row's `period_start` is the start of the minute its export closed in, UTC; a copy exporting twice in one minute writes two rows, which readers add up. Minute rows older than 4 days (longer than the slowest burn window, 3 days) are rolled into hour rows by the hourly job `observability.roll_up`, in the same transaction that deletes them, and hour rows are kept 396 days. A window counts an hour row whole in the hour it starts. Data points with nothing in them are not written. A histogram whose boundaries differ from the catalog's, which would make a latency SLO's share wrong, is not written: the exporter logs `observability.metric_shape_mismatch` once per metric (the digest lists it). A failed insert loses that minute of that copy and logs `observability.store_export_failed`; it is not retried, so a database outage can't pile exports up in memory.

### Q2. Does the parser get the OTLP export?

**Design.** docs/briefs QUESTIONS.md Q30: "The parser role has no database and records no SLO metric, so it gets the OTLP export alone." 7.7: the parser holds no secrets, and modules/knowledge/parser's test lists every variable the parser role may read (`LOG_LEVEL`, `VOICE_VERSION`).

**Reading.** The OTLP settings usually carry the monitoring provider's token (`OTEL_EXPORTER_OTLP_HEADERS`), so declaring them for the parser would give it a secret, and modules/knowledge/parser's test fails on any new parser variable. `env.ts` declares them for the edge and the runner only. `startTelemetry` works in the parser role (context manager and spans, no store), and sends by OTLP only if the variables are in its environment anyway. Whether the parser should export, and with what kind of token, is for Yuri and the integrator (who owns modules/knowledge/parser's list). Conservative until then: the parser exports nothing.

### Q3. How is the log tap's count recorded?

**Design.** docs/briefs QUESTIONS.md Q37: count warning and error lines by message, a bounded number of distinct messages per process, the rest as `other`, into a metric of W1-OPS's own. packages/core's `countMetric` keeps a `code` attribute only when it matches `METRIC_CODE_PATTERN`, which refuses spaces, and many log messages have them.

**Reading.** `voice.log.lines` is recorded through the OpenTelemetry API directly, with its spec in `src/metrics.ts`, so a message keeps its text. The tap bounds it itself: 200 distinct messages per process, each cut to 120 characters; past the bound, `other`. A line that isn't a logger's JSON object, or has no message, counts as `other` when its level is warn or error. Only the level and the message are kept, never the line's fields.

### Q4. How does one runner copy at a time evaluate?

**Design.** docs/briefs QUESTIONS.md Q31: the evaluator runs on a timer in the runner copies, one at a time (a lease row or an advisory lock), not as a pg-boss job.

**Reading.** A lease row (`observability_evaluator`, one row): each copy tries every minute to take or renew it in one statement; the holder keeps it while it runs, and another copy takes it once `lease_expires_at` (150 s after the holder's last run) has passed. A copy that stops gives the lease up at once. An advisory lock was not used: a session lock lives on one pooled connection, and a transaction lock would hold a transaction open while pages are mailed, which pins the cluster's xmin (modules/webhooks/service). The row also keeps `first_run_at`, when any evaluator first ran on this database: a switch with no report fires once that is older than its `staleAfterMs`, so a fresh deploy doesn't page at once and a fresh database still pages for a switch that never reports (the 26-hour ones included).

### Q5. When does an alert fire and resolve, and what do its pages say?

**Design.** 13.4: pages go to a person only when callers are affected. docs/briefs QUESTIONS.md Q31, Q34: a page when an alert fires and when it resolves, under a subject that stays the same for one alert, naming the runbook; it resolves after its condition has been false for 5 minutes in a row.

**Reading.** An alert key per condition (`switch:<name>`; later `burn:<slo>:…`, `probe:…`, `log:…`). It fires on the first run its condition is true; a true condition while it fires keeps it firing and updates its summary, with no new page; it resolves after 5 minutes of false runs in a row (`RESOLVE_AFTER_MS`), and a condition the rule no longer names (a switch turned off) counts as false. The subject is `[DevResponse Voice] <key>`, the body starts `FIRING since …` or `RESOLVED at …`, then the summary (codes, names, counts and times only), the runbook path and the rule. The mail's idempotency key is the alert, its firing time and the kind, so a retried page isn't sent twice where the mailer supports it. A page that fails stays owed and is retried each minute; while any page is owed, or a rule failed, the heartbeat URL isn't requested, so the paging tool pages on its own. With `OBSERVABILITY_PAGE_EMAILS` unset, pages are off and owed, and the heartbeat stops while an alert fires.

**Decided** (Yuri, 9 December 2026, item 6 of the open decisions after Wave 1): for the pilot, `OBSERVABILITY_PAGE_EMAILS` and `OBSERVABILITY_DIGEST_EMAILS` hold Yuri's own address, on staging and on production. Before production, Yuri chooses a paging tool that takes email and checks a heartbeat (`OBSERVABILITY_HEARTBEAT_URL`).

### Q6. When does the evaluator report wal_archive and job_queue?

**Design.** docs/briefs QUESTIONS.md Q36.

**Reading.** As Q36 says, on the evaluator's timer by the copy holding the lease. `job_queue`: a queue with nothing ready counts 0; a queue with ready jobs and pg-boss's null counts as unmeasured; the report is the largest measured age, and nothing is reported while no queue was measured (the switch then goes stale and pages after 5 minutes, which is conservative). `wal_archive`: nothing is reported while `pg_stat_archiver.last_archived_time` is null (the database never archived), so an environment without archiving must list it in `OBSERVABILITY_SWITCHES_OFF`, or it pages.

### Q7. How does a probe call run, and what does each failure mean?

**Design.** 13.4: "It checks the greeting, one tool and the hang-up." docs/briefs QUESTIONS.md Q32, Q33; contracts Q270 (`placeProbeCall`, `probeCallStatus`, `PROBE_CALLS`).

**Reading.** The script is a pause of 8 s for the greeting, "What is the probe passphrase?" in English, a pause of 12 s, "Thank you, goodbye.", then the carrier hangs up: it rings 20 s and lasts at most 45 s. The probe polls the carrier's status every 2 s; a call still up past its limits is hung up and fails `not_ended`. The checks run in order and the first that fails is the probe's `failure`: `not_placed`, `not_answered`, `not_ended` (the carrier's: a failed `carrier` sample, with the VendorError's kind, `unavailable` for a status, `timeout` for `not_ended`), then `no_call`, `no_greeting`, `no_tool_answer`, `no_hangup` (a failed `voice.inbound` sample on the engine of the call's row, or the active engine without one, as `unavailable`). Voice's records are matched by the test numbers, `inbound`, and a start between 30 s before placing and 30 s after the carrier's end (two machines' clocks); exactly one row must match, so a stray call fails `no_call` rather than check the wrong one. The greeting is an agent turn before the first caller turn. The passphrase must appear, case, accents and punctuation aside, as whole words in an agent turn after the caller's question. The hang-up is Voice's `ended_at`, within 10 s of the carrier's end, waited for up to 15 s. The greeting's latency (`latency_ms`) is the first agent turn's `at_ms`. A probe whose row can't be saved has already recorded its samples; the job then fails, and is not retried (the next runs 5 minutes later). When the active carrier can't place probe calls (no `placeProbeCall`), the job does nothing and logs `observability.probe_unsupported`; when any of the four settings is unset, probes are off.

### Q8. What exactly do the API checks check?

**Design.** 13.4 "API checks against each vendor run every minute, including a search on the active search index's test space"; docs/briefs QUESTIONS.md Q33; contracts `Adapter.check`.

**Reading.** Each minute, for each dependency with a binding, `check()` runs on every adapter of it at Ready or Live (Coded ones aren't checked, and a dependency without a binding is skipped). The search index's test-space search is its adapter's own `check()`. The voice engines' and carriers' `check` takes a credential: the platform's default one for the adapter's vendor (`env:<vendor>`); without one the check is skipped and logged (`observability.api_check_no_credential`), never run with an organization's key. Each adapter's check has 10 s, past which it counts as `timeout`; an error that isn't a VendorError counts as `unavailable`. One sample is recorded per dependency and adapter, so an adapter bound under two dependencies (a carrier for `carrier` and `carrier.numbers`) is checked and counted under each. Every check runs at once, each with its own timeout (the integrator's review of #145), so one minute's checks end within about one timeout whatever hangs, and the job (exclusive, 50 s) never runs past its time. Reading the platform's credential is Voice's own work: when it fails or takes past the timeout, the check is skipped and logged (`observability.api_check_credential_failed`), not counted against the vendor.

### Q9. How do the burn-rate, safety-net and log rules read the store?

**Design.** docs/briefs QUESTIONS.md Q34 (burn rates), Q37 (log lines); 13.4 "the safety net taking calls".

**Reading.** Each rule reads the metric store over windows of whole minutes: a window of N minutes holds the current minute and the N - 1 before it (rows are stored by the minute their export closed in, so a count reaches the store within about two minutes). Burn rate: bad share over `1 - target`, with Q34's pairs and floor as `BURN_ALERTS` in `src/burn.ts`; one alert per SLO (`burn:<slo>`) firing when either page pair burns, so the 6 h pair keeps an hour's burn firing until its 30-minute window cools. The safety net: `safety_net:calls` fires while the last 10 minutes (`SIGNAL_WINDOW_MS`) counted any `answered_by=safety_net` call; `safety_net_limits` doesn't page (IN-7, by design). Log lines: `log:<name>` fires while the last 10 minutes counted the line at `error`; a warning with the same text doesn't count. The two messages are copied into `PAGED_LOG_LINES`, since a package may not import another domain's code (AGENTS.md rule 1); a test reads both packages' sources and fails if a message changes. W1-SAFE's per-organization `safety net took calls` line is left to the digest, since the count in `voice.inbound.calls` already pages for those calls.

### Q10. What does the digest read, and how does it see every watched line?

**Design.** 13.4 "Everything else goes to a daily digest"; docs/briefs/W1-OPS.md "The rules, as code"; docs/briefs QUESTIONS.md Q37.

**Reading.** Once a day at 12:00 UTC (7 or 8 in the morning in Eastern Canada), over the last 24 hours, by email to `OBSERVABILITY_DIGEST_EMAILS`; nothing when unset. Sources: the metric store (SLOs this month, slow burns at Q34's 1x over 3 days and 6 hours with at least one bad event, and log lines); `observability_probes`; `vendor_health` (failed API checks are the platform account's probe samples; rate limits are `rate_limited` samples on any account, by account kind only); `jobs.metrics()` (`failed` is pg-boss's kept failures, not the last day's); `kb_docs` with `status = 'failed'` updated in the period, read in each organization's own transaction (its table has forced row-level security) and counted by `error.code` only. Vendor events are named log lines copied into `DIGEST_LOG_LINES` and checked against their packages' sources. A failed send throws, so the job retries; the mail's idempotency key is the date. The log tap keeps its cap of 200 distinct messages per process, but every message a rule or the digest watches (`WATCHED_LOG_MESSAGES`: the paged lines, the digest's named lines and `knowledge.deletion_overdue`) is always counted as itself and takes no place under the cap, so a long-running copy that has seen many other messages still pages (the integrator's review of #146).

### Q11. How long does a nightly job's alert line keep its page firing?

**Design.** 13.4: pages only when callers are affected. W2-CONS's nightly purge logs one error line when do-not-call rows sit under a key no longer configured (modules/calls/consent `UNKNOWN_KEY_ALERT`), which the integrator asked to page.

**Reading.** Each paged log line has its own window (`windowMs` in `PAGED_LOG_LINES`). Lines logged as things happen keep 10 minutes. A nightly job's line keeps 25 hours, so the alert stays firing until a night's run no longer logs it, rather than resolving 15 minutes after a single line while the cause remains.

### Q12. How does the database volume page, and is it on /v1/ops/health?

**Design.** 13.4 "Detection"; docs/briefs/QUESTIONS.md Q44 (Yuri, 9 December 2026); contracts `DATABASE_VOLUME`; packages/db `volume_reports`.

**Reading.** One alert, `volume:postgres`, firing while the newest report of `DATABASE_VOLUME.volume` has a size, is no older than `staleAfterMs` by the database's clock, and holds `pageAtShare` of it or more; it resolves as every page does. Other volumes' rows are ignored. With no size, no report or a stale one, nothing pages, and the daily digest's first line says which (and the share otherwise). The runbook is W1-INFRA's "The database is full" in infra/runbook.md. `GET /v1/ops/health` is W1-API's route (modules/core/org-api), so the newest report isn't shown there from this package; that would be a change request to W1-API.
