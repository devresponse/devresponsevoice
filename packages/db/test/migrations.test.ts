import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRepoRoot } from '@devresponse/voice-core';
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
    expect(await migrate(database.adminUrl, discoverMigrations())).toEqual([]);
  });

  it('rolls back a failing file and records nothing of it', async () => {
    const root = workspace({ '20991231235959_core_broken.sql': 'CREATE TABLE half_done (x int);\nSELECT nope;' });
    const broken = [...discoverMigrations(), ...discoverMigrations(root)];
    await expect(migrate(database.adminUrl, broken)).rejects.toThrow(/20991231235959_core_broken.sql failed/);
    const client = new pg.Client({ connectionString: database.adminUrl });
    await client.connect();
    try {
      const tables = await client.query("select 1 from pg_class where relname = 'half_done'");
      const recorded = await client.query("select 1 from voice.migrations where name like '2099%'");
      expect([tables.rowCount, recorded.rowCount]).toEqual([0, 0]);
    } finally {
      await client.end();
    }
  });

  it('reports the error that stopped a file, not the failed rollback and unlock after it', async () => {
    // The file ends its own connection: the ROLLBACK and the unlock that follow fail too, and must not
    // hide why it stopped.
    const root = workspace({ '20991231235957_core_dies.sql': 'SELECT pg_terminate_backend(pg_backend_pid());' });
    const dying = [...discoverMigrations(), ...discoverMigrations(root)];
    const error = await migrate(database.adminUrl, dying).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MigrationError);
    expect(String((error as Error).message)).toMatch(/20991231235957_core_dies.sql failed: terminating connection/);
  });

  it('applies two runners at once only once (advisory lock)', async () => {
    const root = workspace({ '20991231235958_core_once.sql': 'CREATE TABLE applied_once (x int);' });
    const all = [...discoverMigrations(), ...discoverMigrations(root)];
    const [first, second] = await Promise.all([migrate(database.adminUrl, all), migrate(database.adminUrl, all)]);
    expect([...(first ?? []), ...(second ?? [])].map((x) => x.name)).toEqual(['20991231235958_core_once']);
  });
});

describe('no-transaction files', () => {
  const database = useTestDatabase();

  it('honours `-- voice:no-transaction`, which CREATE INDEX CONCURRENTLY needs', async () => {
    const root = workspace({
      '20991231235956_core_concurrent.sql':
        '-- voice:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS migrations_by_module ON voice.migrations (module);',
    });
    const applied = await migrate(database.adminUrl, [...discoverMigrations(), ...discoverMigrations(root)]);
    expect(applied.map((m) => m.name)).toEqual(['20991231235956_core_concurrent']);
  });
});

describe('db/apply.sh', () => {
  const database = useTestDatabase();

  it('runs the migrate command (advisory lock, no-transaction files), and sets up APP_LOGIN', () => {
    const run = spawnSync('bash', [join(findRepoRoot(), 'db/apply.sh')], {
      env: { ...process.env, DATABASE_URL: database.adminUrl, APP_LOGIN: database.appLogin, APP_LOGIN_PASSWORD: '' },
      encoding: 'utf8',
    });
    const out = run.stdout;
    expect({ code: run.status, err: run.stderr }).toEqual({ code: 0, err: '' });
    expect(out).toContain('0 migrations applied');
    expect(out).toContain(`app login ${database.appLogin} may switch to the Voice roles`);
  });

  it('refuses to start without DATABASE_URL', () => {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.DATABASE_URL;
    const run = spawnSync('bash', [join(findRepoRoot(), 'db/apply.sh')], { env, encoding: 'utf8' });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('set DATABASE_URL');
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
