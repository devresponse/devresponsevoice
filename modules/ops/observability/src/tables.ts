// Kysely types of W1-OPS's own tables in the ops module (db/migrations/20261229000900_ops_baseline.sql):
// ops.metric_points, ops.alert_evaluator, ops.alerts, ops.probes. All are platform tables: none holds
// an organization's data (docs/briefs/W1-OPS.md, "Your tables"). Every query runs inside `scoped` or
// `platform`, as the ops module (db/README.md, "Rules").

import { type AllTables, type AnyTransaction, inModule, type ModuleTables, withPlatform } from '@devresponse/voice-db';
import type { ColumnType, Kysely, Transaction } from 'kysely';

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
  'ops.probes': ObservabilityProbesTable;
  'ops.metric_points': ObservabilityMetricPointsTable;
  'ops.alert_evaluator': ObservabilityEvaluatorTable;
  'ops.alerts': ObservabilityAlertsTable;
}

/** Every table, with this package's own typed as above. */
export type ObservabilityDatabase = Omit<ModuleTables<'ops'>, keyof ObservabilityTables> & ObservabilityTables;

/** Runs `work` as the ops module in `tx` (inModule). */
export function scoped<T>(
  tx: AnyTransaction,
  work: (db: Transaction<ObservabilityDatabase>) => Promise<T>,
): Promise<T> {
  return inModule(tx, 'ops', work);
}

/** Runs `work` as the ops module in a platform transaction of its own. */
export function platform<T>(
  db: Kysely<unknown> | Kysely<AllTables>,
  work: (db: Transaction<ObservabilityDatabase>) => Promise<T>,
): Promise<T> {
  return withPlatform(db, (tx) => scoped(tx, work));
}
