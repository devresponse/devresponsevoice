// Runs every test file on Node 24 (design 20.3.1 rule 7: tests pass on Bun and Node 24).
// Usage: node toolchain/testing/src/run-node.ts [paths...]   (default: the whole repository)
// Bun runs the same files with `bun test`.

import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'docs', 'coverage', 'dist']);
const TEST_FILE = /\.test\.ts$/;

export function findTestFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && TEST_FILE.test(entry.name)) found.push(path);
    }
  };
  if (statSync(root).isDirectory()) walk(root);
  else if (TEST_FILE.test(root)) found.push(root);
  return found.sort();
}

function main(): number {
  if (typeof process.versions.bun === 'string') {
    console.error('run-node.ts runs tests on Node. On Bun, use `bun test`.');
    return 2;
  }
  const repo = resolve(import.meta.dirname, '../../..');
  const targets = process.argv.slice(2);
  const roots = targets.length > 0 ? targets.map((t) => resolve(t)) : [repo];
  const files = roots.flatMap(findTestFiles);
  if (files.length === 0) {
    console.error('No test files found.');
    return 1;
  }
  console.log(`Node ${process.version}: ${files.length} test files`);
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=spec', ...files.map((f) => relative(repo, f))],
    {
      cwd: repo,
      stdio: 'inherit',
    },
  );
  return result.status ?? 1;
}

if (import.meta.main) process.exitCode = main();
