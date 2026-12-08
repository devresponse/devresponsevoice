import { describe, expect, it } from '@devresponse/voice-testing';
import { migrationOrderRefusals, migrationTime } from '../src/migration-order.ts';

const DB_ROLES = 'packages/db/migrations/20261208220000_db_roles_and_helpers.sql';
const DB_TABLES = 'packages/db/migrations/20261208220100_db_shared_tables.sql';
const KNOWLEDGE = 'packages/knowledge/migrations/20261210093000_knowledge_kb_docs.sql';
const OLDER = 'packages/uploads/migrations/20261208215900_uploads_table.sql';
const SAME_TIME = 'packages/uploads/migrations/20261208220100_uploads_table.sql';

describe('migrationTime (AGENTS.md rule 5)', () => {
  it("reads the time of a package's migration, nested packages included", () => {
    expect(migrationTime(DB_ROLES)).toBe('20261208220000');
    expect(migrationTime('packages/billing/catalog/migrations/20270101000000_billing-catalog_plans.sql')).toBe(
      '20270101000000',
    );
    expect(migrationTime('apps/server/migrations/20270101000000_server_x.sql')).toBe('20270101000000');
  });

  it('ignores every other file', () => {
    for (const path of [
      'packages/db/src/migrations.ts',
      'packages/db/migrations/README.md',
      'packages/db/migrations/2026120822_db_short_time.sql',
      'packages/db/migrations/old/20261208220000_db_x.sql',
      'packages/db/node_modules/x/migrations/20261208220000_x_y.sql',
      'toolchain/migrations/20261208220000_x_y.sql',
      'apps/migrations/20261208220000_x_y.sql',
      'docs/migrations/20261208220000_x_y.sql',
    ]) {
      expect(migrationTime(path)).toBeNull();
    }
  });
});

describe('migrationOrderRefusals', () => {
  const onBase = [DB_ROLES, DB_TABLES, 'packages/db/src/migrations.ts', 'README.md'];

  it('accepts new migrations after the latest on the base, and any other change', () => {
    expect(
      migrationOrderRefusals({ onBase, added: [KNOWLEDGE, 'packages/knowledge/src/x.ts'], changedOrRemoved: [] }),
    ).toEqual([]);
    expect(
      migrationOrderRefusals({ onBase, added: [], changedOrRemoved: ['packages/db/src/migrations.ts', 'README.md'] }),
    ).toEqual([]);
  });

  it('accepts anything while the base has no migration', () => {
    expect(migrationOrderRefusals({ onBase: ['README.md'], added: [OLDER, DB_ROLES], changedOrRemoved: [] })).toEqual(
      [],
    );
  });

  it('refuses a new migration that sorts before or with the latest on the base, naming both', () => {
    const refusals = migrationOrderRefusals({ onBase, added: [OLDER, SAME_TIME, KNOWLEDGE], changedOrRemoved: [] });
    expect(refusals.map((refusal) => refusal.path)).toEqual([OLDER, SAME_TIME]);
    for (const refusal of refusals) expect(refusal.reason).toContain(DB_TABLES);
  });

  it('refuses changing or removing a migration that is on the base', () => {
    const refusals = migrationOrderRefusals({ onBase, added: [], changedOrRemoved: [DB_ROLES, DB_TABLES] });
    expect(refusals.map((refusal) => refusal.path)).toEqual([DB_ROLES, DB_TABLES]);
    expect(refusals[0]?.reason).toContain('add a new migration instead');
  });
});
