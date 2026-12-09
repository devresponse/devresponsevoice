// The schema spec against the design's table list, SCHEMA.md and a migrated database.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { renderSchema } from '../src/spec/render.ts';
import { DESIGN_TABLES, SHARED_TABLES, TABLES } from '../src/spec/tables.ts';
import { isNullable, pgType } from '../src/spec/types.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();

interface DbColumn {
  table_name: string;
  column_name: string;
  type: string;
  nullable: boolean;
}

async function columns(): Promise<DbColumn[]> {
  const result = await sql<DbColumn>`
    select c.relname as table_name, a.attname as column_name, format_type(a.atttypid, a.atttypmod) as type,
           not a.attnotnull as nullable
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`.execute(database.db);
  return result.rows;
}

describe('the schema spec (design 20.5 F2)', () => {
  it('covers every table of design 8 and 14.7, once', () => {
    const names = TABLES.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const table of DESIGN_TABLES) expect(names).toContain(table);
  });

  it("gives F2 exactly the shared tables of its card, plus the runner's table, the dead man's switches and the volume reports", () => {
    const f2 = TABLES.filter((t) => t.owner === 'F2').map((t) => t.name);
    expect(f2.sort()).toEqual([...SHARED_TABLES, 'voice_migrations', 'dead_mans_switches', 'volume_reports'].sort());
  });

  it('adds the columns and tables the merged contracts ask for (docs/briefs/F2.md)', () => {
    const has = (table: string, column: string) =>
      TABLES.find((t) => t.name === table)?.columns.some((c) => c.name === column) ?? false;
    expect(has('calls', 'credential_version')).toBe(true);
    expect(has('call_attempt_legs', 'credential_id')).toBe(true);
    expect(has('call_attempt_legs', 'credential_version')).toBe(true);
    expect(has('call_tasks', 'route_failures')).toBe(true);
    expect(has('consents', 'in_writing')).toBe(true);
    expect(has('billing_accounts', 'paid_until')).toBe(true);
    expect(has('billing_accounts', 'call_limit_seconds')).toBe(true);
    expect(has('billing_plans', 'call_limit_seconds')).toBe(true);
    expect(has('contact_pins', 'wrong_entries')).toBe(true);
    expect(has('contact_pins', 'locked_at')).toBe(true);
    expect(has('contact_text_codes', 'sent_at')).toBe(true);
    for (const column of ['org_id', 'appointment_id', 'action', 'slot_id', 'call_id', 'requested_at']) {
      expect(has('appointment_change_requests', column)).toBe(true);
    }
  });

  it('gives every organization table an org_id column', () => {
    for (const table of TABLES.filter((t) => t.access === 'org' || t.access === 'org-or-platform')) {
      const column = table.name === 'orgs' ? 'id' : 'org_id';
      expect({ table: table.name, has: table.columns.some((c) => c.name === column) }).toEqual({
        table: table.name,
        has: true,
      });
    }
  });

  it('matches SCHEMA.md (run `bun run spec:schema` in packages/db after changing it)', () => {
    const written = readFileSync(new URL('../SCHEMA.md', import.meta.url), 'utf8');
    expect(written).toBe(renderSchema());
  });
});

describe('the migrated database', () => {
  it("has F2's tables with exactly the spec's columns, types and nullability", async () => {
    const actual = await columns();
    for (const table of TABLES.filter((t) => t.owner === 'F2')) {
      const got = actual
        .filter((c) => c.table_name === table.name)
        .map((c) => ({ column: c.column_name, type: c.type, nullable: c.nullable }));
      const want = table.columns.map((c) => ({ column: c.name, type: pgType(c.type), nullable: isNullable(c) }));
      expect({ table: table.name, columns: got }).toEqual({ table: table.name, columns: want });
    }
  });

  it('forces row-level security on every table with org_id, with the platform policy', async () => {
    const result = await sql<{ table: string; enabled: boolean; forced: boolean; policies: string[] | null }>`
      select c.relname as table, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
             (select array_agg(p.polname::text order by p.polname) from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped)
      order by 1`.execute(database.db);
    expect(result.rows.length).toBeGreaterThan(10);
    for (const row of result.rows) {
      expect({ table: row.table, enabled: row.enabled, forced: row.forced }).toEqual({
        table: row.table,
        enabled: true,
        forced: true,
      });
      expect({ table: row.table, platform: row.policies?.includes('voice_platform_all') }).toEqual({
        table: row.table,
        platform: true,
      });
    }
  });

  it('isolates organization tables per organization, and keeps platform tables from voice_app', async () => {
    const result = await sql<{ table: string; policies: string[] | null; app_select: boolean }>`
      select c.relname as table,
             (select array_agg(p.polname::text order by p.polname) from pg_policy p where p.polrelid = c.oid) as policies,
             has_table_privilege('voice_app', c.oid, 'SELECT') as app_select
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'`.execute(database.db);
    const byName = new Map(result.rows.map((r) => [r.table, r]));
    for (const table of TABLES.filter((t) => t.owner === 'F2' && t.name !== 'voice_migrations')) {
      const row = byName.get(table.name);
      const isolated = table.access !== 'platform';
      expect({
        table: table.name,
        isolated: row?.policies?.includes('voice_org_isolation') ?? false,
        appSelect: row?.app_select,
      }).toEqual({ table: table.name, isolated, appSelect: isolated });
    }
    expect(byName.get('voice_migrations')?.app_select).toBe(false);
  });
});
