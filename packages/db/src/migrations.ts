// The migration runner with per-package discovery (design 20.5 F2; AGENTS.md rules 4 and 5).
//
// Every package under apps/ and packages/ may hold `migrations/*.sql`, named
// `<UTC timestamp>_<package>_<what>.sql`: a 14-digit YYYYMMDDHHMMSS time, the package's short name
// (its npm name without `@devresponse/voice-`) and lower snake_case words. Nobody edits a list:
// `discoverMigrations` finds them all and orders them by name, so by time, across packages.
//
// `migrate` applies what hasn't run, each file in its own transaction (or none, for a file whose
// first line is `-- voice:no-transaction`, which CREATE INDEX CONCURRENTLY needs), and records each in
// `voice_migrations` with its SHA-256. It holds an advisory lock, so two processes starting at once
// apply each file once. It refuses to start when an applied file changed or disappeared, or when a
// new file sorts before one already applied, because each means the database and the code disagree
// about the schema (QUESTIONS.md Q5).

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findRepoRoot, listPackages, SERVICE_FOLDERS, shortName } from '@devresponse/voice-core';
import pg from 'pg';

export interface Migration {
  /** The file name, which is also its key in `voice_migrations`. */
  name: string;
  /** The package's short name, as in the file name. */
  package: string;
  /** The file, relative to the repository root. */
  path: string;
  sql: string;
  checksum: string;
  /** False when the first line is `-- voice:no-transaction`. */
  transactional: boolean;
}

const FILE = /^(\d{14})_([a-z0-9]+(?:-[a-z0-9]+)*)_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const NO_TRANSACTION = /^--\s*voice:no-transaction\s*$/;

/** Whether `stamp` is a real UTC time written as YYYYMMDDHHMMSS. */
function isTimestamp(stamp: string): boolean {
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  const date = new Date(iso);
  return !Number.isNaN(date.getTime()) && date.toISOString() === iso.replace('Z', '.000Z');
}

/** Reads one migration file, or throws naming what is wrong with its name. */
export function readMigration(file: string, relativePath: string, expectedPackage: string): Migration {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  const match = FILE.exec(name);
  if (match === null) {
    throw new Error(`${relativePath}: a migration is named <YYYYMMDDHHMMSS>_<package>_<what>.sql (AGENTS.md rule 5)`);
  }
  const [, stamp = '', pkg = ''] = match;
  if (!isTimestamp(stamp)) throw new Error(`${relativePath}: ${stamp} is not a UTC time as YYYYMMDDHHMMSS`);
  if (pkg !== expectedPackage) {
    throw new Error(`${relativePath}: names package "${pkg}", but it is in ${expectedPackage}`);
  }
  const sql = readFileSync(file, 'utf8');
  return {
    name,
    package: pkg,
    path: relativePath,
    sql,
    checksum: createHash('sha256').update(sql).digest('hex'),
    transactional: !NO_TRANSACTION.test(sql.split('\n', 1)[0] ?? ''),
  };
}

/** Every package's migrations, in the order they run. Throws on a misnamed file or a repeated name. */
export function discoverMigrations(root: string = findRepoRoot()): Migration[] {
  const found: Migration[] = [];
  for (const pkg of listPackages(root)) {
    if (!SERVICE_FOLDERS.some((folder) => pkg.path.startsWith(folder))) continue;
    const dir = join(pkg.dir, 'migrations');
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
      found.push(readMigration(join(dir, entry.name), `${pkg.path}/migrations/${entry.name}`, shortName(pkg.name)));
    }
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
      await client.query(`CREATE TABLE IF NOT EXISTS voice_migrations (
        name text PRIMARY KEY,
        package text NOT NULL,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      const applied = new Map(
        (
          await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM voice_migrations')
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
      `the migrations and the database disagree; nothing was applied:\n  ${problems.join('\n  ')}\nA migration never changes once merged: add a new one (packages/db/runbook.md).`,
    );
  }
  return pending;
}

async function apply(client: pg.Client, migration: Migration): Promise<void> {
  const record = (): Promise<unknown> =>
    client.query('INSERT INTO voice_migrations (name, package, checksum) VALUES ($1, $2, $3)', [
      migration.name,
      migration.package,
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
