// The package's own import boundaries (README "How contracts are written", rule 8). The main entry
// and /fakes load in production, where the image installs no dev dependency, so nothing outside
// src/suites/ may load the test API, and nothing outside src/suites/ may load a suite at run time:
// a fake may import a suite's types (`import type`), never its code. An `import { type X }` still
// loads its module once types are stripped, so only `import type` and `export type` count as types.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@devresponse/voice-testing';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Every .ts file under src/, as a path relative to src/ with forward slashes. */
function sourceFiles(dir = SRC, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory()) files.push(...sourceFiles(`${dir}${entry.name}/`, `${relative}/`));
    else if (entry.name.endsWith('.ts')) files.push(relative);
  }
  return files.sort();
}

/** One module a file names: in an import or export statement, a side-effect import, or import(). */
interface ModuleReference {
  specifier: string;
  /** True only for `import type ... from` and `export type ... from`, which leave nothing at run time. */
  typeOnly: boolean;
  line: number;
}

/** Statements that name a module, from their keyword to the specifier. */
const STATEMENT = /^[ \t]*(import|export)\b(\s+type\b)?[^'"`;]*?(?:\bfrom\s*)?['"]([^'"]+)['"]/gm;
/** Dynamic imports anywhere in the file. */
const DYNAMIC = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function moduleReferences(source: string): ModuleReference[] {
  const lineOf = (index: number) => source.slice(0, index).split('\n').length;
  const references: ModuleReference[] = [];
  for (const match of source.matchAll(STATEMENT)) {
    const [, , type, specifier] = match;
    if (specifier !== undefined) {
      references.push({ specifier, typeOnly: type !== undefined, line: lineOf(match.index ?? 0) });
    }
  }
  for (const match of source.matchAll(DYNAMIC)) {
    const [, specifier] = match;
    if (specifier !== undefined) references.push({ specifier, typeOnly: false, line: lineOf(match.index ?? 0) });
  }
  return references;
}

/** Whether a specifier, seen from `file` (relative to src/), names the test API or a suite. */
function testOnly(file: string, specifier: string): boolean {
  if (specifier === '@devresponse/voice-testing' || specifier.startsWith('@devresponse/voice-testing/')) return true;
  if (!specifier.startsWith('.')) return false;
  const resolved = new URL(specifier, new URL(file, 'file:///src/')).pathname;
  return resolved.startsWith('/src/suites/');
}

describe('import boundaries (README rule 8)', () => {
  it('reads statements, type-only forms and dynamic imports as the runtimes do', () => {
    const references = moduleReferences(
      [
        "import type { A } from '../suites/a.ts';",
        "import { type B } from '../suites/b.ts';",
        'import {',
        '  C,',
        "} from '../suites/c.ts';",
        "export type { D } from '../suites/d.ts';",
        "export { E } from '../suites/e.ts';",
        "import '../suites/f.ts';",
        "const g = await import('../suites/g.ts');",
      ].join('\n'),
    );
    expect(references.map((reference) => [reference.specifier, reference.typeOnly])).toEqual([
      ['../suites/a.ts', true],
      ['../suites/b.ts', false],
      ['../suites/c.ts', false],
      ['../suites/d.ts', true],
      ['../suites/e.ts', false],
      ['../suites/f.ts', false],
      ['../suites/g.ts', false],
    ]);
    expect(testOnly('fakes/x.ts', '../suites/a.ts')).toBe(true);
    expect(testOnly('index.ts', './suites/index.ts')).toBe(true);
    expect(testOnly('fakes/x.ts', '../domains/a.ts')).toBe(false);
    expect(testOnly('vendors/x.ts', '@devresponse/voice-testing')).toBe(true);
  });

  it('nothing outside src/suites/ loads the test API or a suite at run time', () => {
    const files = sourceFiles().filter((file) => !file.startsWith('suites/'));
    expect(files).toContain('index.ts');
    expect(files).toContain('fakes/index.ts');
    const violations: string[] = [];
    for (const file of files) {
      for (const reference of moduleReferences(readFileSync(`${SRC}${file}`, 'utf8'))) {
        if (!reference.typeOnly && testOnly(file, reference.specifier)) {
          violations.push(`src/${file}:${reference.line} loads ${reference.specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the package depends on nothing but zod at run time, and on the test API only for its suites', () => {
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(['zod']);
    expect(Object.keys(manifest.devDependencies ?? {})).toContain('@devresponse/voice-testing');
  });
});
