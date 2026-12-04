// The merge bot's step (design 20.3.2, AGENTS.md rule 6): after each merge to main, regenerate
// bun.lock, the OpenAPI document and the API client, so no pull request commits them.
// Generators are discovered, not listed: every package with a "generate" script runs, in
// workspace-layout.json order (the server's OpenAPI document before the client built from it).
//   bun toolchain/ci/src/regenerate.ts           regenerate only
//   bun toolchain/ci/src/regenerate.ts --stage   then `git add` the generated files that changed

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { isGenerated } from './generated.ts';
import { packagesWithScript, run, runEverywhere } from './scripts.ts';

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

function main(stage: boolean): void {
  run('bun', ['install'], repo);
  const count = runEverywhere(repo, 'generate');
  if (count === 0) console.log('No package defines "generate" yet: only bun.lock is regenerated.');
  if (stage) {
    const staged = stageGenerated();
    console.log(staged.length === 0 ? 'Nothing changed.' : `Staged:\n${staged.join('\n')}`);
  }
}

if (import.meta.main) main(process.argv.includes('--stage'));
