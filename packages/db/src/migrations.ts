// The migration runner (db/README.md, "Migrations"; AGENTS.md rules 4 and 5).
//
// Every migration of the Voice database is a file in db/migrations at the repository root, named
// `<UTC timestamp>_<module>_<what>.sql`: a 14-digit YYYYMMDDHHMMSS time, the module (`voice` for the
// shared foundation, `jobs` for the queue) and lower snake_case words. They run in name order, so by
// time. db/apply.sh applies the same files with psql and records them the same way.
//
// `migrate` applies what hasn't run, each file in its own transaction (or none, for a file whose
// first line is `-- voice:no-transaction`, which CREATE INDEX CONCURRENTLY needs), and records each in
// `voice.migrations` by its name without `.sql`, with its SHA-256. It holds an advisory lock, so two
// processes starting at once apply each file once. It refuses to start when an applied file changed or
// disappeared, or when a new file sorts before one already applied, because each means the database
// and the code disagree about the schema.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findRepoRoot } from '@devresponse/voice-core';
import pg from 'pg';

export interface Migration {
  /** The file name without `.sql`, which is its key in `voice.migrations`. */
  name: string;
  /** The module, as in the file name. */
  module: string;
  /** The file, relative to the repository root. */
  path: string;
  sql: string;
  checksum: string;
  /** False when the first line is `-- voice:no-transaction`. */
  transactional: boolean;
}

/** Where the migrations live, relative to the repository root. */
export const MIGRATIONS_FOLDER = 'db/migrations';

const FILE = /^(\d{14})_([a-z][a-z0-9]*)_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const NO_TRANSACTION = /^--\s*voice:no-transaction\s*$/;

/** Whether `stamp` is a real UTC time written as YYYYMMDDHHMMSS. */
function isTimestamp(stamp: string): boolean {
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  const date = new Date(iso);
  return !Number.isNaN(date.getTime()) && date.toISOString() === iso.replace('Z', '.000Z');
}

/** Reads one migration file, or throws naming what is wrong with its name. */
export function readMigration(file: string, relativePath: string): Migration {
  const fileName = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const match = FILE.exec(fileName);
  if (match === null) {
    throw new Error(`${relativePath}: a migration is named <YYYYMMDDHHMMSS>_<module>_<what>.sql (db/README.md)`);
  }
  const [, stamp = '', module = ''] = match;
  if (!isTimestamp(stamp)) throw new Error(`${relativePath}: ${stamp} is not a UTC time as YYYYMMDDHHMMSS`);
  const sql = readFileSync(file, 'utf8');
  return {
    name: fileName.slice(0, -'.sql'.length),
    module,
    path: relativePath,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
    transactional: !NO_TRANSACTION.test(sql.split('\n', 1)[0] ?? ''),
  };
}

/** The migrations in db/migrations, in the order they run. Throws on a misnamed file or a repeated time. */
export function discoverMigrations(root: string = findRepoRoot()): Migration[] {
  const dir = join(root, MIGRATIONS_FOLDER);
  if (!existsSync(dir)) throw new Error(`${dir}: no migrations folder`);
  const found: Migration[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
    found.push(readMigration(join(dir, entry.name), `${MIGRATIONS_FOLDER}/${entry.name}`));
  }
  found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < found.length; i++) {
    const previous = found[i - 1];
    const current = found[i];
    if (previous !== undefined && current !== undefined && previous.name.slice(0, 14) === current.name.slice(0, 14)) {
      throw new Error(
        `${previous.path} and ${current.path} share the time ${current.name.slice(0, 14)}: give one a later time, so the order is clear`,
      );
    }
  }
  return found;
}

/** Thrown when the database and the migration files disagree. Nothing has been applied. */
export class MigrationError extends Error {
  override readonly name = 'MigrationError';
}

export interface MigrateOptions {
  /** Called for each file applied. */
  onApplied?: (migration: Migration) => void;
}

/** An arbitrary constant: the advisory lock key the runner holds while it migrates. */
const LOCK_KEY = 7_412_003_118;

/**
 * Applies every migration not yet applied, in order, on the database at `connectionString`, and
 * returns the ones it applied. Runs as the connection's own user, which owns the tables.
 */
export async function migrate(
  connectionString: string,
  migrations: readonly Migration[],
  options: MigrateOptions = {},
): Promise<Migration[]> {
  const client = new pg.Client({ connectionString, application_name: 'voice-migrate' });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS voice;
        CREATE TABLE IF NOT EXISTS voice.migrations (
          name text PRIMARY KEY,
          module text NOT NULL,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )`);
      const applied = new Map(
        (
          await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM voice.migrations')
        ).rows.map((row) => [row.name, row.checksum]),
      );
      const pending = plan(migrations, applied);
      for (const migration of pending) {
        await apply(client, migration);
        options.onApplied?.(migration);
      }
      return pending;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } finally {
    await client.end();
  }
}

/** The migrations to apply, or a MigrationError when the files and the database disagree. */
export function plan(migrations: readonly Migration[], applied: ReadonlyMap<string, string>): Migration[] {
  const byName = new Map(migrations.map((m) => [m.name, m]));
  const problems: string[] = [];
  for (const [name, checksum] of applied) {
    const migration = byName.get(name);
    if (migration === undefined) problems.push(`${name} was applied but its file is gone`);
    else if (migration.checksum !== checksum) problems.push(`${migration.path} changed after it was applied`);
  }
  const latest = [...applied.keys()].sort().at(-1);
  const pending = migrations.filter((m) => !applied.has(m.name));
  for (const migration of pending) {
    if (latest !== undefined && migration.name < latest) {
      problems.push(`${migration.path} sorts before ${latest}, which is already applied: give it a later time`);
    }
  }
  if (problems.length > 0) {
    throw new MigrationError(
      `the migrations and the database disagree; nothing was applied:\n  ${problems.join('\n  ')}\nA migration never changes once merged: add a new one (db/README.md).`,
    );
  }
  return pending;
}

async function apply(client: pg.Client, migration: Migration): Promise<void> {
  const record = (): Promise<unknown> =>
    client.query('INSERT INTO voice.migrations (name, module, checksum) VALUES ($1, $2, $3)', [
      migration.name,
      migration.module,
      migration.checksum,
    ]);
  try {
    if (!migration.transactional) {
      await client.query(migration.sql);
      await record();
      return;
    }
    await client.query('BEGIN');
    try {
      // No parameters, so pg sends the simple protocol, which runs every statement in the file.
      await client.query(migration.sql);
      await record();
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } catch (error) {
    throw new MigrationError(`${migration.path} failed: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}
