// The shape of the schema spec (spec/tables.ts): every table of design 8 and 14.7, with its owner,
// its access rule and every column. F2 creates the shared tables; every other table is created by
// its owner package's own migration, from this spec (AGENTS.md rule 5; design 20.3.2).

/** Who may read and write a table's rows (design 12 "Tenant isolation"; roles.ts). */
export type TableAccess =
  /**
   * An organization table: `org_id` not null, forced row-level security. `voice_app` sees only the
   * rows of the organization its transaction runs as (`withOrg`); `voice_platform` sees every row.
   */
  | 'org'
  /**
   * As `org`, but `org_id` may be null for the operator's own rows (an operator event, the operator's
   * trunk, an `/v1/ops` call that names no organization). Only `voice_platform` sees those.
   */
  | 'org-or-platform'
  /** The platform's own data, with no organization: only `voice_platform`, forced row-level security. */
  | 'platform'
  /** Tables a library manages in its own schema (pg-boss). Reached only through that library. */
  | 'library';

export interface ColumnSpec {
  name: string;
  /**
   * The Postgres type as `format_type` prints it, shortened: `timestamptz` for `timestamp with time
   * zone`, `int` for `integer`, `bool` for `boolean`. A trailing `?` means the column is nullable.
   */
  type: string;
  /** The default, as SQL, when there is one. */
  default?: string;
  note: string;
}

export interface TableSpec {
  name: string;
  /** The work package that writes the migration (design 20.5). */
  owner: string;
  /** Its folder (workspace-layout.json). */
  package: string;
  /** Where the design defines it. */
  design: string;
  access: TableAccess;
  /** `voice_app` may only insert and read: rows are never changed, and only the platform deletes them. */
  appendOnly?: boolean;
  /** What a row is, and anything the columns don't say. */
  note: string;
  columns: ColumnSpec[];
  /** Keys, constraints and indexes, as SQL-like lines. */
  keys: string[];
}

/** A column. `type` ends in `?` when the column is nullable. */
export function col(name: string, type: string, note: string, options: { default?: string } = {}): ColumnSpec {
  return { name, type, note, ...options };
}

/** The columns every organization table ends with (design 8: "and timestamps"). */
export function timestamps(): ColumnSpec[] {
  return [
    col('created_at', 'timestamptz', 'When the row was inserted.', { default: 'now()' }),
    col('updated_at', 'timestamptz', 'When the row last changed; kept by the `voice_touch_updated_at` trigger.', {
      default: 'now()',
    }),
  ];
}

/** `created_at` alone, for rows that never change. */
export function createdAt(): ColumnSpec {
  return col('created_at', 'timestamptz', 'When the row was inserted.', { default: 'now()' });
}

/** The `org_id` column of an organization table. */
export function orgId(nullable = false): ColumnSpec {
  return col(
    'org_id',
    nullable ? 'text?' : 'text',
    nullable
      ? "The kit's organization ID (6.4), or null for the operator's own rows. References `orgs`."
      : "The kit's organization ID (6.4). References `orgs`; row-level security filters on it.",
  );
}

/** Expands the short type names to what `format_type` prints. */
export function pgType(type: string): string {
  const base = type.endsWith('?') ? type.slice(0, -1) : type;
  const array = base.endsWith('[]');
  const name = array ? base.slice(0, -2) : base;
  const long =
    { timestamptz: 'timestamp with time zone', int: 'integer', bool: 'boolean', time: 'time without time zone' }[
      name
    ] ?? name;
  return array ? `${long}[]` : long;
}

export function isNullable(column: ColumnSpec): boolean {
  return column.type.endsWith('?');
}
