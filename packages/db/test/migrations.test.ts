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

/** A throwaway workspace whose packages hold the given migration files. */
function workspace(files: Record<string, Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'voice-migrations-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*', 'phase0'] }));
  for (const [pkg, migrations] of Object.entries(files)) {
    const dir = join(root, pkg === 'phase0' ? 'phase0' : join('packages', pkg));
    mkdirSync(join(dir, 'migrations'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@devresponse/voice-${pkg}` }));
    for (const [name, body] of Object.entries(migrations)) writeFileSync(join(dir, 'migrations', name), body);
  }
  return root;
}

describe('discoverMigrations (AGENTS.md rules 4 and 5)', () => {
  it("orders every package's files by time and skips folders outside apps/ and packages/", () => {
    const root = workspace({
      knowledge: { '20261210000000_knowledge_docs.sql': 'select 1;' },
      db: { '20261208000000_db_first.sql': 'select 1;', 'notes.txt': '' },
      phase0: { '20261201000000_phase0_x.sql': 'select 1;' },
    });
    const found = discoverMigrations(root);
    expect(found.map((m) => m.path)).toEqual([
      'packages/db/migrations/20261208000000_db_first.sql',
      'packages/knowledge/migrations/20261210000000_knowledge_docs.sql',
    ]);
    expect(found[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a misnamed file, a wrong package or an impossible time', () => {
    expect(() => discoverMigrations(workspace({ db: { 'create_tables.sql': '' } }))).toThrow(/is named/);
    expect(() => discoverMigrations(workspace({ db: { '20261208000000_knowledge_x.sql': '' } }))).toThrow(
      /names package "knowledge"/,
    );
    expect(() => discoverMigrations(workspace({ db: { '20261340000000_db_x.sql': '' } }))).toThrow(/not a UTC time/);
  });

  it('refuses two files with the same time', () => {
    const root = workspace({ db: { '20261208000000_db_a.sql': '' }, uploads: { '20261208000000_uploads_b.sql': '' } });
    expect(() => discoverMigrations(root)).toThrow(/share the time/);
  });

  it('reads the no-transaction marker', () => {
    const root = workspace({
      db: { '20261208000000_db_x.sql': '-- voice:no-transaction\nCREATE INDEX CONCURRENTLY x ON y (z);' },
    });
    expect(discoverMigrations(root)[0]?.transactional).toBe(false);
  });

  it("finds this repository's migrations, F2's first", () => {
    const found = discoverMigrations();
    expect(found[0]?.name).toBe('20261208220000_db_roles_and_helpers.sql');
    expect(found.map((m) => m.package)).toContain('db');
  });
});

describe('plan', () => {
  const m = (name: string, checksum = 'c'): Migration => ({
    name,
    package: 'db',
    path: `packages/db/migrations/${name}`,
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
    expect(run).toThrow(/1 changed after it was applied/);
    expect(run).toThrow(/3 was applied but its file is gone/);
    expect(run).toThrow(/2 sorts before 3/);
  });
});

describe('migrate', () => {
  const database = useTestDatabase();

  it('applies nothing twice', async () => {
    expect(database.migrations.length).toBeGreaterThanOrEqual(2);
    expect(await migrate(database.url, discoverMigrations())).toEqual([]);
  });

  it('rolls back a failing file and records nothing of it', async () => {
    const root = workspace({ db: { '20991231235959_db_broken.sql': 'CREATE TABLE half_done (x int);\nSELECT nope;' } });
    const broken = [...discoverMigrations(), ...discoverMigrations(root)];
    await expect(migrate(database.url, broken)).rejects.toThrow(/20991231235959_db_broken.sql failed/);
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    try {
      const tables = await client.query("select 1 from pg_class where relname = 'half_done'");
      const recorded = await client.query("select 1 from voice_migrations where name like '2099%'");
      expect([tables.rowCount, recorded.rowCount]).toEqual([0, 0]);
    } finally {
      await client.end();
    }
  });

  it('applies two runners at once only once (advisory lock)', async () => {
    const root = workspace({ db: { '20991231235958_db_once.sql': 'CREATE TABLE applied_once (x int);' } });
    const all = [...discoverMigrations(), ...discoverMigrations(root)];
    const [first, second] = await Promise.all([migrate(database.url, all), migrate(database.url, all)]);
    expect([...(first ?? []), ...(second ?? [])].map((x) => x.name)).toEqual(['20991231235958_db_once.sql']);
  });
});

describe('readMigration', () => {
  it('keeps the file name and package', () => {
    const root = workspace({ db: { '20261208000000_db_x.sql': 'select 1;' } });
    const migration = readMigration(
      join(root, 'packages/db/migrations/20261208000000_db_x.sql'),
      'packages/db/migrations/20261208000000_db_x.sql',
      'db',
    );
    expect(migration).toMatchObject({ name: '20261208000000_db_x.sql', package: 'db', transactional: true });
  });
});
