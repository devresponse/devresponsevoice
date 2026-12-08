// The merge bot's step (design 20.3.2, AGENTS.md rule 6): after each merge to main, regenerate
// bun.lock, the OpenAPI document and the API client, so no pull request commits them.
// Generators are discovered, not listed: every package with a "generate" script runs, in
// workspace-layout.json order (the server's OpenAPI document before the client built from it).
// The order of the steps is in regenerationSteps below.
//   bun toolchain/ci/src/regenerate.ts           regenerate only
//   bun toolchain/ci/src/regenerate.ts --stage   the merge bot's mode: do nothing when the newest
//                                                commit is itself a regeneration; otherwise
//                                                regenerate and `git add` the generated files
//                                                that changed

import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { isGenerated, isRegeneration } from './generated.ts';
import { missingRequiredScript, packagesWithScript, run } from './scripts.ts';

const repo = resolve(import.meta.dirname, '../../..');

export function generators(root: string): string[] {
  return packagesWithScript(root, 'generate').map((pkg) => pkg.path);
}

/** Paths from `git status --porcelain=v1 -z`, without the two status columns. */
export function changedPaths(porcelain: string): string[] {
  const paths: string[] = [];
  const records = porcelain.split('\0').filter(Boolean);
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] ?? '';
    paths.push(record.slice(3));
    // A rename or copy is followed by its source path, which is not a change of its own.
    if (record[0] === 'R' || record[0] === 'C') i += 1;
  }
  return paths;
}

function stageGenerated(): string[] {
  const status = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: repo,
    encoding: 'utf8',
  });
  if (status.status !== 0) throw new Error(`git status failed: ${status.stderr}`);
  const generated = changedPaths(status.stdout).filter(isGenerated);
  if (generated.length > 0) run('git', ['add', '--all', '--', ...generated], repo);
  return generated;
}

export interface Step {
  command: string;
  args: string[];
  cwd: string;
}

/**
 * What the merge bot runs, in order:
 * 1. `bun install`, so the generators have their libraries.
 * 2. Every package's "generate" script.
 * 3. `bun install` again when a generator ran. A generator can write or change a package.json (the
 *    API client package exists only as generated output), so only now does the lock cover every
 *    package, and only now are the libraries the typecheck needs installed.
 * 4. `bun install --frozen-lockfile`, which changes nothing and fails when the lock about to be
 *    committed is not the one a release build (the Dockerfile's default) accepts.
 */
export function regenerationSteps(root: string): Step[] {
  const install: Step = { command: 'bun', args: ['install'], cwd: root };
  const frozen: Step = { command: 'bun', args: ['install', '--frozen-lockfile'], cwd: root };
  const generate = generators(root).map(
    (path): Step => ({ command: 'bun', args: ['run', 'generate'], cwd: join(root, path) }),
  );
  return generate.length === 0 ? [install, frozen] : [install, ...generate, install, frozen];
}

/** The paths the newest commit changed against its first parent; none when that can't be read. */
function newestCommitPaths(): string[] {
  const diff = spawnSync('git', ['diff', '--name-only', '--no-renames', 'HEAD^1', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  });
  return diff.status === 0 ? diff.stdout.split('\n').filter(Boolean) : [];
}

function main(stage: boolean): void {
  if (stage && isRegeneration(newestCommitPaths())) {
    console.log('The newest commit changed only generated files: it is a regeneration. Nothing to do.');
    return;
  }
  const missing = missingRequiredScript(repo, 'generate');
  if (missing !== null) throw new Error(missing);
  const steps = regenerationSteps(repo);
  for (const step of steps) run(step.command, step.args, step.cwd);
  if (steps.length === 2) console.log('No package defines "generate" yet: only bun.lock is regenerated.');
  if (stage) {
    const staged = stageGenerated();
    console.log(staged.length === 0 ? 'Nothing changed.' : `Staged:\n${staged.join('\n')}`);
  }
}

if (import.meta.main) {
  try {
    main(process.argv.includes('--stage'));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
