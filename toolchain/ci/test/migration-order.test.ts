import { describe, expect, it } from '@devresponse/voice-testing';
import { migrationOrderRefusals, migrationTime } from '../src/migration-order.ts';

const DB_ROLES = 'db/migrations/20261208220000_voice_foundation.sql';
const DB_TABLES = 'db/migrations/20261208220100_core_baseline.sql';
const KNOWLEDGE = 'db/migrations/20261210093000_knowledge_docs.sql';
const OLDER = 'db/migrations/20261208215900_core_uploads.sql';
const SAME_TIME = 'db/migrations/20261208220100_core_uploads.sql';

describe('migrationTime (AGENTS.md rule 5)', () => {
  it('reads the time of a migration in db/migrations', () => {
    expect(migrationTime(DB_ROLES)).toBe('20261208220000');
    expect(migrationTime('db/migrations/20270101000000_billing_plans.sql')).toBe('20270101000000');
  });

  it('ignores every other file', () => {
    for (const path of [
      'packages/db/src/migrations.ts',
      'db/migrations/README.md',
      'db/migrations/2026120822_core_short_time.sql',
      'db/migrations/old/20261208220000_core_x.sql',
      'packages/db/migrations/20261208220000_db_x.sql',
      'apps/server/migrations/20270101000000_server_x.sql',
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
      migrationOrderRefusals({
        onBase,
        added: [KNOWLEDGE, 'modules/knowledge/service/src/x.ts'],
        changedOrRemoved: [],
      }),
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
