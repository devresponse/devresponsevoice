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

export interface ObservabilityTables {
  observability_metric_points: ObservabilityMetricPointsTable;
}
