// Migration order (AGENTS.md rule 5; design 9.3): every package's migrations run in the order of the
// UTC time that starts their names, and the runner in packages/db refuses to start when a file it
// applied changed or disappeared, or when a new file sorts before one it already applied. Staging
// applies main on every merge, so a pull request that adds a migration older than one on main, or
// changes or removes one that is on main, would merge cleanly and then stop staging. This check fails
// such a pull request first, naming each file, so the file is renamed or restored before it merges.
//   bun toolchain/ci/src/migration-order.ts [base]   base defaults to HEAD^1, the base side of the
//                                                    merge commit GitHub checks out for a pull request
// This file imports only node: modules.

import { spawnSync } from 'node:child_process';

/**
 * A migration's file name: `<14-digit UTC time>_<rest>.sql` (AGENTS.md rule 5), in a folder named
 * `migrations` of a package under `apps/` or `packages/`. The time is the first group. The runner
 * checks the rest of the name.
 */
export const MIGRATION_NAME = /^(\d{14})_[^/]+\.sql$/;

/** The time a migration's name starts with, or null for a path that isn't a migration. */
export function migrationTime(path: string): string | null {
  const segments = path.split('/');
  if (segments.length < 4 || (segments[0] !== 'apps' && segments[0] !== 'packages')) return null;
  if (segments.includes('node_modules') || segments.at(-2) !== 'migrations') return null;
  return MIGRATION_NAME.exec(segments.at(-1) ?? '')?.[1] ?? null;
}

export interface MigrationChanges {
  /** Every file on the base. */
  onBase: readonly string[];
  /** Files the pull request adds. */
  added: readonly string[];
  /** Files on the base that the pull request changes or removes. */
  changedOrRemoved: readonly string[];
}

export interface MigrationRefusal {
  path: string;
  reason: string;
}

/** What the pull request may not do to migrations, one entry per file. */
export function migrationOrderRefusals(changes: MigrationChanges): MigrationRefusal[] {
  const refusals: MigrationRefusal[] = [];
  const onBase = changes.onBase.filter((path) => migrationTime(path) !== null);
  const latest = onBase.reduce<{ path: string; time: string } | null>((found, path) => {
    const time = migrationTime(path) ?? '';
    return found === null || time > found.time ? { path, time } : found;
  }, null);
  for (const path of changes.changedOrRemoved) {
    if (migrationTime(path) === null) continue;
    refusals.push({
      path,
      reason:
        'is a migration on the base, which staging has applied: never change or remove one, add a new migration instead',
    });
  }
  for (const path of changes.added) {
    const time = migrationTime(path);
    if (time === null || latest === null || time > latest.time) continue;
    refusals.push({
      path,
      reason: `sorts before or with ${latest.path}, the latest migration on the base, so the runner would refuse to start where that one is applied. Rename it to the current UTC time`,
    });
  }
  return refusals;
}

function git(args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
}

function paths(output: string): string[] {
  return output.split('\0').filter(Boolean);
}

function main(base: string): number {
  const onBase = git(['ls-tree', '-r', '-z', '--name-only', base]);
  const added = git(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${base}...HEAD`]);
  const changed = git(['diff', '--name-only', '--no-renames', '--diff-filter=MD', '-z', `${base}...HEAD`]);
  if (onBase.status !== 0 || added.status !== 0 || changed.status !== 0) {
    console.error(`git could not compare with ${base}; is the base fetched?`);
    return 2;
  }
  const changes = { onBase: paths(onBase.stdout), added: paths(added.stdout), changedOrRemoved: paths(changed.stdout) };
  const refusals = migrationOrderRefusals(changes);
  if (refusals.length === 0) {
    const count = changes.added.filter((path) => migrationTime(path) !== null).length;
    console.log(`${count} new migration(s), each after every migration on ${base}; none on it changed or removed.`);
    return 0;
  }
  for (const refusal of refusals) console.error(`${JSON.stringify(refusal.path)}: ${refusal.reason}.`);
  console.error(`\n${refusals.length} migration(s) would stop the runner where main is applied (AGENTS.md rule 5).`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = main(process.argv[2] ?? 'HEAD^1');
}
