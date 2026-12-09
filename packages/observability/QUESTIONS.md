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
