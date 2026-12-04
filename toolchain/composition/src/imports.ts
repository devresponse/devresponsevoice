// Lists every module specifier in a package's source: static imports, re-exports, import types,
// dynamic import() and require(). Uses TypeScript's own pre-processor, so comments and strings
// can't fool it.

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

const SOURCE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

export interface ImportSite {
  /** Relative to the repository root, with forward slashes. */
  file: string;
  specifier: string;
}

/** Files under `dir` whose name passes `keep`, relative to the repository root, sorted. */
export function filesIn(repo: string, dir: string, keep: (name: string) => boolean): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && keep(entry.name)) files.push(path);
    }
  };
  walk(join(repo, dir));
  return files.map((file) => relative(repo, file).split('\\').join('/')).sort();
}

export function sourceFiles(repo: string, dir: string): string[] {
  return filesIn(repo, dir, (name) => SOURCE.test(name) && !name.endsWith('.d.ts'));
}

export function importsOf(source: string): string[] {
  const info = ts.preProcessFile(source, true, true);
  return info.importedFiles.map((ref) => ref.fileName);
}

export function importSites(repo: string, dir: string): ImportSite[] {
  return sourceFiles(repo, dir).flatMap((file) =>
    importsOf(readFileSync(join(repo, file), 'utf8')).map((specifier) => ({ file, specifier })),
  );
}

export function isRelative(specifier: string): boolean {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

export function isBuiltin(specifier: string): boolean {
  return specifier.startsWith('node:');
}
