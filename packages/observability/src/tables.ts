// Kysely types of W1-OPS's own tables (migrations/). All are platform tables: none holds an
// organization's data (docs/briefs/W1-OPS.md, "Your tables").

import type { ColumnType } from 'kysely';

/** bigint and double precision columns come back from `pg` as strings or numbers; write numbers. */
type Numeric = ColumnType<number, number, number>;

export interface ObservabilityMetricPointsTable {
  period_start: ColumnType<Date, Date | string, Date | string>;
  span_seconds: ColumnType<number, number, number>;
  metric: string;
  attributes: ColumnType<Record<string, string>, string, string>;
  value: Numeric;
  sum: ColumnType<number | null, number | null, number | null>;
  buckets: ColumnType<string[] | null, number[] | null, number[] | null>;
}

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

export interface ObservabilityEvaluatorTable {
  id: ColumnType<number, number | undefined, number>;
  holder: string;
  lease_expires_at: Timestamp;
  first_run_at: Timestamp;
  last_run_at: Timestamp;
}

export interface ObservabilityAlertsTable {
  key: string;
  rule: string;
  firing: boolean;
  fired_at: Timestamp;
  false_since: NullableTimestamp;
  resolved_at: NullableTimestamp;
  summary: string;
  runbook: string;
  fired_page_sent_at: NullableTimestamp;
  resolved_page_sent_at: NullableTimestamp;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface ObservabilityProbesTable {
  id: string;
  placed_at: Timestamp;
  engine: string;
  carrier: string;
  ok: boolean;
  failure: string | null;
  latency_ms: number | null;
  call_id: string | null;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export interface ObservabilityTables {
  observability_probes: ObservabilityProbesTable;
  observability_metric_points: ObservabilityMetricPointsTable;
  observability_evaluator: ObservabilityEvaluatorTable;
  observability_alerts: ObservabilityAlertsTable;
}
