// Generated files (AGENTS.md rule 6, design 20.3.2): bun.lock, every openapi.json and the API
// client are written only by the merge bot, on main. A pull request that changes one fails.
// The one exception is the first bun.lock: F1 adds it while main has none.
//   bun toolchain/ci/src/generated.ts [base]     base defaults to HEAD^1, the base side of the
//                                                 merge commit GitHub checks out for a pull request

import { spawnSync } from 'node:child_process';

export const GENERATED: readonly RegExp[] = [/^bun\.lock$/, /(^|\/)openapi\.json$/, /^packages\/api-client\//];

export function isGenerated(path: string): boolean {
  return GENERATED.some((pattern) => pattern.test(path));
}

/** The changed paths a pull request may not contain. `onBase` says whether the base has the file. */
export function forbiddenChanges(changed: readonly string[], onBase: (path: string) => boolean): string[] {
  return changed.filter((path) => isGenerated(path) && (path !== 'bun.lock' || onBase(path)));
}

function git(args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout };
}

function main(base: string): number {
  const diff = git(['diff', '--name-only', '--no-renames', `${base}...HEAD`]);
  if (diff.status !== 0) {
    console.error(`git diff against ${base} failed; is the base fetched?`);
    return 2;
  }
  const changed = diff.stdout.split('\n').filter(Boolean);
  const bad = forbiddenChanges(changed, (path) => git(['cat-file', '-e', `${base}:${path}`]).status === 0);
  if (bad.length === 0) {
    console.log(`No generated files among ${changed.length} changed file(s).`);
    return 0;
  }
  for (const path of bad) {
    console.error(`${path}: generated; the merge bot regenerates it on main after merge. Revert it in this branch.`);
  }
  console.error(
    '\nAGENTS.md rule 6: declare dependencies in package.json and let CI write bun.lock, openapi.json and the client.',
  );
  return 1;
}

if (import.meta.main) process.exitCode = main(process.argv[2] ?? 'HEAD^1');
