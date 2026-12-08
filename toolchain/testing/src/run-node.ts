// Runs every test file on Node 24 (design 20.3.1 rule 7: tests pass on Bun and Node 24).
// Usage: node toolchain/testing/src/run-node.ts [paths...]   (default: the whole repository)
// Bun runs the same files with `bun test`.

import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';

const SKIP = new Set(['node_modules', '.git', 'docs', 'coverage', 'dist']);
const TEST_FILE = /\.test\.ts$/;
// Every name `bun test` picks up: .test, _test, .spec and _spec before .ts, .tsx, .js or .jsx, and
// before the module forms .mts, .cts, .mjs and .cjs.
const BUN_TEST_FILE = /(?:\.test|_test|\.spec|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/;

function walk(root: string, keep: (name: string) => boolean): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && keep(entry.name)) found.push(path);
    }
  };
  if (statSync(root).isDirectory()) visit(root);
  else if (keep(basename(root))) found.push(root);
  return found.sort();
}

/** The test files this runner runs on Node: those named `*.test.ts` (AGENTS.md, "Tests"). */
export function findTestFiles(root: string): string[] {
  return walk(root, (name) => TEST_FILE.test(name));
}

/**
 * Files that `bun test` runs and this runner does not, such as `a.spec.ts`, `a_test.ts` or
 * `a.test.tsx`. Each would be tested on Bun only, so the runner refuses to go on while one exists.
 */
export function findBunOnlyTestFiles(root: string): string[] {
  return walk(root, (name) => BUN_TEST_FILE.test(name) && !TEST_FILE.test(name));
}

function main(): number {
  if (typeof process.versions.bun === 'string') {
    console.error('run-node.ts runs tests on Node. On Bun, use `bun test`.');
    return 2;
  }
  const repo = resolve(import.meta.dirname, '../../..');
  const targets = process.argv.slice(2);
  const roots = targets.length > 0 ? targets.map((t) => resolve(t)) : [repo];
  const bunOnly = roots.flatMap(findBunOnlyTestFiles);
  if (bunOnly.length > 0) {
    for (const file of bunOnly) console.error(`${relative(repo, file)}: Bun would run this file and Node would not.`);
    console.error('Name every test file *.test.ts, so it runs on both runtimes (AGENTS.md, "Tests").');
    return 1;
  }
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
