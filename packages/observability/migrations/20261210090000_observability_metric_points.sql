-- Voice's own store of the SLO metrics (W1-OPS; design 13.4 "SLOs", 7.1 "Monitoring"; docs/briefs
-- QUESTIONS.md Q30; packages/observability QUESTIONS.md Q1).
--
-- Each edge and runner copy's metric reader exports every minute, with delta temporality, one row per
-- metric and attribute set: a counter's sum in `value`; a histogram's count in `value`, its sum in
-- `sum` and its count per bucket, on the catalog's boundaries (contracts LATENCY_BOUNDARIES_MS), in
-- `buckets`. Rows are only inserted, never updated, so copies that write the same minute never lose
-- each other's counts: readers add them up. The roll-up job turns minute rows older than a few days
-- into hour rows (`span_seconds` 3600) and deletes them; hour rows are kept 13 months. Attributes are
-- the catalog's low-cardinality codes only (contracts telemetry.ts): no organization, call, number,
-- name or words (12), so this is a platform table.

CREATE TABLE observability_metric_points (
  -- The start of the minute (or hour) the data point's export closed in, UTC.
  period_start timestamptz NOT NULL,
  span_seconds integer NOT NULL CHECK (span_seconds IN (60, 3600)),
  metric text NOT NULL CHECK (metric ~ '^[a-z][a-z0-9_.]{0,127}$'),
  attributes jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(attributes) = 'object'),
  -- A counter's sum, or a histogram's count.
  value double precision NOT NULL CHECK (value >= 0),
  -- A histogram's sum of values; null for a counter.
  sum double precision,
  -- A histogram's count per bucket: one more than its boundaries; null for a counter.
  buckets bigint[],
  CHECK (period_start = date_trunc(CASE WHEN span_seconds = 60 THEN 'minute' ELSE 'hour' END, period_start, 'UTC')),
  CHECK ((sum IS NULL) = (buckets IS NULL))
);
SELECT voice_platform_table('observability_metric_points', append_only => true);
SELECT voice_platform_may_purge('observability_metric_points');

CREATE INDEX observability_metric_points_metric_period ON observability_metric_points (metric, period_start);
CREATE INDEX observability_metric_points_span_period ON observability_metric_points (span_seconds, period_start);
