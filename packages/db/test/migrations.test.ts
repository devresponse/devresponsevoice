import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import pg from 'pg';
import { discoverMigrations, type Migration, MigrationError, migrate, plan, readMigration } from '../src/migrations.ts';
import { useTestDatabase } from './harness.ts';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A throwaway repository whose db/migrations holds the given files. */
function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'voice-migrations-'));
  roots.push(root);
  mkdirSync(join(root, 'db', 'migrations'), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, 'db', 'migrations', name), body);
  return root;
}

describe('discoverMigrations (db/README.md, "Migrations")', () => {
  it('orders the files by time and skips what is not .sql', () => {
    const root = workspace({
      '20261229000100_core_baseline.sql': 'select 1;',
      '20261229000000_voice_foundation.sql': 'select 1;',
      'README.md': '',
    });
    const found = discoverMigrations(root);
    expect(found.map((m) => m.path)).toEqual([
      'db/migrations/20261229000000_voice_foundation.sql',
      'db/migrations/20261229000100_core_baseline.sql',
    ]);
    expect(found.map((m) => m.module)).toEqual(['voice', 'core']);
    expect(found[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a misnamed file or an impossible time', () => {
    expect(() => discoverMigrations(workspace({ 'create_tables.sql': '' }))).toThrow(/is named/);
    expect(() => discoverMigrations(workspace({ '20261340000000_core_x.sql': '' }))).toThrow(/not a UTC time/);
  });

  it('refuses two files with the same time', () => {
    const root = workspace({ '20261208000000_core_a.sql': '', '20261208000000_calls_b.sql': '' });
    expect(() => discoverMigrations(root)).toThrow(/share the time/);
  });

  it('reads the no-transaction marker', () => {
    const root = workspace({
      '20261208000000_core_x.sql': '-- voice:no-transaction\nCREATE INDEX CONCURRENTLY x ON y (z);',
    });
    expect(discoverMigrations(root)[0]?.transactional).toBe(false);
  });

  it("finds this repository's migrations, the foundation first", () => {
    const found = discoverMigrations();
    expect(found[0]?.name).toBe('20261229000000_voice_foundation');
    expect(found.map((m) => m.module)).toContain('inbox');
  });
});

describe('plan', () => {
  const m = (name: string, checksum = 'c'): Migration => ({
    name,
    module: 'core',
    path: `db/migrations/${name}.sql`,
    sql: '',
    checksum,
    transactional: true,
  });

  it('returns the files not yet applied', () => {
    expect(plan([m('1'), m('2')], new Map([['1', 'c']])).map((x) => x.name)).toEqual(['2']);
  });

  it('refuses an edited, a deleted or an out-of-order file, naming each', () => {
    const run = () =>
      plan(
        [m('1', 'changed'), m('2'), m('4')],
        new Map([
          ['1', 'c'],
          ['3', 'c'],
        ]),
      );
    expect(run).toThrow(MigrationError);
    expect(run).toThrow(/1.sql changed after it was applied/);
    expect(run).toThrow(/3 was applied but its file is gone/);
    expect(run).toThrow(/2.sql sorts before 3/);
  });
});

describe('migrate', () => {
  const database = useTestDatabase();

  it('applies nothing twice', async () => {
    expect(database.migrations.length).toBeGreaterThanOrEqual(2);
    expect(await migrate(database.url, discoverMigrations())).toEqual([]);
  });

  it('rolls back a failing file and records nothing of it', async () => {
    const root = workspace({ '20991231235959_core_broken.sql': 'CREATE TABLE half_done (x int);\nSELECT nope;' });
    const broken = [...discoverMigrations(), ...discoverMigrations(root)];
    await expect(migrate(database.url, broken)).rejects.toThrow(/20991231235959_core_broken.sql failed/);
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      const tables = await client.query("select 1 from pg_class where relname = 'half_done'");
      const recorded = await client.query("select 1 from voice.migrations where name like '2099%'");
      expect([tables.rowCount, recorded.rowCount]).toEqual([0, 0]);
    } finally {
      await client.end();
    }
  });

  it('applies two runners at once only once (advisory lock)', async () => {
    const root = workspace({ '20991231235958_core_once.sql': 'CREATE TABLE applied_once (x int);' });
    const all = [...discoverMigrations(), ...discoverMigrations(root)];
    const [first, second] = await Promise.all([migrate(database.url, all), migrate(database.url, all)]);
    expect([...(first ?? []), ...(second ?? [])].map((x) => x.name)).toEqual(['20991231235958_core_once']);
  });
});

describe('readMigration', () => {
  it('keeps the name without .sql and the module', () => {
    const root = workspace({ '20261208000000_calls_x.sql': 'select 1;' });
    const migration = readMigration(
      join(root, 'db/migrations/20261208000000_calls_x.sql'),
      'db/migrations/20261208000000_calls_x.sql',
    );
    expect(migration).toMatchObject({ name: '20261208000000_calls_x', module: 'calls', transactional: true });
  });
});
