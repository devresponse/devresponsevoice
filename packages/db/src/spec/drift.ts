// Compares a migrated database with the schema spec (tables.ts), for the integrator. AGENTS.md rule 5
// lets a package add tables and columns in its own migrations, so the spec falls behind as builders'
// pull requests merge; this lists what to bring into it. A difference is a table the database has and
// the spec doesn't, or a spec table whose columns differ in name, order, type, nullability or default.
// A spec table that no migration has created yet is not one: its owner hasn't been built. Keys,
// constraints and indexes are not compared. `bun run spec:drift` in packages/db runs it against
// DATABASE_URL, after `bun run migrate`.

import pg from 'pg';
import { TABLES } from './tables.ts';
import { isNullable, pgType, type TableSpec } from './types.ts';

/** One column of a migrated database, as `format_type` and `pg_get_expr` print it. */
export interface DatabaseColumn {
  table: string;
  column: string;
  type: string;
  nullable: boolean;
  /** Null when the column has none; a generated column's expression is not a default. */
  default: string | null;
}

/** A default as the spec writes it: without the casts Postgres adds, so `'{}'::jsonb` is `'{}'`. */
function bare(sql: string | null | undefined): string {
  return (sql ?? '').replaceAll(/::[a-z ]+(\[\])?/g, '');
}

function show(column: { column: string; type: string; nullable: boolean; default: string | null }): string {
  const fallback = bare(column.default);
  return `${column.column} ${column.type}${column.nullable ? ' null' : ''}${fallback === '' ? '' : ` default ${fallback}`}`;
}

/** The differences between a database's columns and the spec, one line each; none when they agree. */
export function compareSchema(columns: readonly DatabaseColumn[], tables: readonly TableSpec[] = TABLES): string[] {
  const actual = new Map<string, DatabaseColumn[]>();
  for (const column of columns) actual.set(column.table, [...(actual.get(column.table) ?? []), column]);
  const specified = new Set(tables.map((t) => t.name));
  const differences: string[] = [];
  for (const [table, found] of actual) {
    if (!specified.has(table)) differences.push(`${table}: not in the spec (${found.map(show).join(', ')})`);
  }
  for (const table of tables) {
    const found = actual.get(table.name);
    if (found === undefined) continue;
    const have = found.map(show);
    const want = table.columns.map((c) =>
      show({ column: c.name, type: pgType(c.type), nullable: isNullable(c), default: c.default ?? null }),
    );
    const before = differences.length;
    for (const column of have)
      if (!want.includes(column)) differences.push(`${table.name}: the database has ${column}`);
    for (const column of want) if (!have.includes(column)) differences.push(`${table.name}: the spec has ${column}`);
    if (differences.length === before && have.join() !== want.join()) {
      differences.push(`${table.name}: the database orders its columns ${found.map((c) => c.column).join(', ')}`);
    }
  }
  return differences;
}

/** Reads the columns of every table in the public schema of the database at `url`. */
export async function readColumns(url: string): Promise<DatabaseColumn[]> {
  const client = new pg.Client({ connectionString: url, application_name: 'voice-spec-drift' });
  await client.connect();
  try {
    const result = await client.query<DatabaseColumn>(`
      select c.relname as "table", a.attname as "column", format_type(a.atttypid, a.atttypmod) as "type",
             not a.attnotnull as "nullable",
             case when a.attgenerated = '' then pg_get_expr(d.adbin, d.adrelid) end as "default"
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
      order by c.relname, a.attnum`);
    return result.rows;
  } finally {
    await client.end();
  }
}

/** `compareSchema` for the database at `url`. */
export async function schemaDrift(url: string): Promise<string[]> {
  return compareSchema(await readColumns(url));
}
