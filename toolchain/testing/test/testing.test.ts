import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { findBunOnlyTestFiles, findTestFiles } from '../src/run-node.ts';
import { ASSERTION_CASE_VARIABLE, ASSERTION_CASES, type AssertionCase } from './fixtures/assertions.fixture.ts';

const order: string[] = [];

describe('@devresponse/voice-testing', () => {
  beforeAll(() => {
    order.push('beforeAll');
  });
  beforeEach(async () => {
    await Promise.resolve();
    order.push('beforeEach');
  });
  afterEach(() => {
    order.push('afterEach');
  });
  afterAll(() => {
    expect(order).toEqual([
      'beforeAll',
      'beforeEach',
      'afterEach',
      'beforeEach',
      'afterEach',
      'beforeEach',
      'afterEach',
    ]);
  });

  it('runs hooks around each test', () => {
    expect(order.slice(0, 2)).toEqual(['beforeAll', 'beforeEach']);
  });

  it('supports async tests and promise matchers', async () => {
    await expect(Promise.resolve(3)).resolves.toBe(3);
    await expect(Promise.reject(new Error('boom'))).rejects.toThrow('boom');
  });

  it('supports the shared matchers', () => {
    expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 2] });
    expect({ a: 1, b: { c: 'x' } }).toMatchObject({ b: { c: 'x' } });
    expect([1, 2, 3]).toContain(2);
    expect([{ id: 1 }]).toContainEqual({ id: 1 });
    expect('hello').toHaveLength(5);
    expect({ a: { b: 2 } }).toHaveProperty('a.b', 2);
    expect('voice').toMatch(/oic/);
    expect(5).toBeGreaterThan(4);
    expect(0.1 + 0.2).toBeCloseTo(0.3);
    expect(undefined).toBeUndefined();
    expect(null).toBeNull();
    expect(new Date(0)).toBeInstanceOf(Date);
    expect(1).not.toBe(2);
    expect(() => {
      throw new TypeError('bad input');
    }).toThrow(TypeError);
  });
});

describe('toMatchObject compares Dates on both runtimes', () => {
  it('matches equal Dates, at the top level, nested and in arrays', () => {
    expect(new Date(5)).toMatchObject(new Date(5));
    expect({ at: new Date(5), id: 1 }).toMatchObject({ at: new Date(5) });
    expect({ list: [{ at: new Date(5) }] }).toMatchObject({ list: [{ at: new Date(5) }] });
  });

  it('refuses a Date that differs, at the top level, nested and in arrays', () => {
    expect(() => expect(new Date(0)).toMatchObject(new Date(1))).toThrow();
    expect(() => expect({ at: new Date(0) }).toMatchObject({ at: new Date(1) })).toThrow();
    expect(() => expect({ list: [{ at: new Date(0) }] }).toMatchObject({ list: [{ at: new Date(1) }] })).toThrow();
    expect(() => expect({ at: '1970-01-01T00:00:00.000Z' }).toMatchObject({ at: new Date(0) })).toThrow();
    // As Node's expect has it: an invalid Date matches nothing, not even another invalid Date.
    expect(() => expect({ at: new Date(Number.NaN) }).toMatchObject({ at: new Date(Number.NaN) })).toThrow();
  });

  it('negates a match that only a Date breaks', () => {
    expect({ at: new Date(0), id: 1 }).not.toMatchObject({ at: new Date(1), id: 1 });
    expect(() => expect({ at: new Date(5) }).not.toMatchObject({ at: new Date(5) })).toThrow();
  });

  it('still matches the rest of the object as before', () => {
    expect(() => expect({ at: new Date(5), id: 1 }).toMatchObject({ at: new Date(5), id: 2 })).toThrow();
    expect({ at: new Date(5), id: 1 }).not.toMatchObject({ id: 2 });
  });
});

describe('expect.assertions counts on both runtimes', () => {
  const fixture = resolve(import.meta.dirname, 'fixtures/assertions.fixture.ts');
  const onBun = typeof process.versions.bun === 'string';

  /** Runs the fixture's case on this runtime's test runner and says whether the run passed. */
  function passes(chosen: AssertionCase): boolean {
    const args = onBun ? ['test', fixture] : ['--test', fixture];
    // Node marks a test process with NODE_TEST_CONTEXT, and a child that inherits it reports to its
    // parent and does not set its own exit code. The child here is a run of its own.
    const { NODE_TEST_CONTEXT: _parentRun, ...env } = process.env;
    const result = spawnSync(process.execPath, args, {
      cwd: import.meta.dirname,
      env: { ...env, [ASSERTION_CASE_VARIABLE]: chosen },
      encoding: 'utf8',
    });
    return result.status === 0;
  }

  it('passes in the test that declares it when the count is met', () => {
    expect.assertions(2);
    expect(1).toBe(1);
    expect(2).toBe(2);
  });

  for (const [chosen, expected] of Object.entries(ASSERTION_CASES)) {
    it(
      `${expected.passes ? 'passes' : 'fails'} a test in the case "${chosen}"`,
      () => {
        expect(passes(chosen as AssertionCase)).toBe(expected.passes);
      },
      { timeout: 30_000 },
    );
  }
});

describe('the Node runner sees every file bun test runs', () => {
  const names = ['a.test.ts', 'b.spec.ts', 'c_test.ts', 'd.test.tsx', 'e_spec.ts', 'f.test.js', 'g.spec.jsx'];

  function scratch(): string {
    const root = mkdtempSync(join(tmpdir(), 'voice-testing-'));
    mkdirSync(join(root, 'pkg/test'), { recursive: true });
    mkdirSync(join(root, 'node_modules/x'), { recursive: true });
    for (const name of [...names, 'helper.ts', 'latest.ts']) writeFileSync(join(root, 'pkg/test', name), '');
    writeFileSync(join(root, 'node_modules/x/x.spec.ts'), '');
    return root;
  }

  it('runs *.test.ts and reports every other name Bun would run', () => {
    const root = scratch();
    try {
      const at = (name: string): string => join(root, 'pkg/test', name);
      expect(findTestFiles(root)).toEqual([at('a.test.ts')]);
      expect(findBunOnlyTestFiles(root)).toEqual(names.filter((name) => name !== 'a.test.ts').map(at));
      expect(findBunOnlyTestFiles(at('b.spec.ts'))).toEqual([at('b.spec.ts')]);
      expect(findBunOnlyTestFiles(at('a.test.ts'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports the module forms of those names too, which Bun runs as well', () => {
    const modules = ['h.test.mts', 'i.test.mjs', 'j.test.cts', 'k.test.cjs', 'l.spec.mts', 'm_test.mjs', 'n_spec.cts'];
    const root = mkdtempSync(join(tmpdir(), 'voice-testing-'));
    try {
      mkdirSync(join(root, 'pkg/test/sub'), { recursive: true });
      const at = (name: string): string => join(root, 'pkg/test/sub', name);
      // The last three are not tests by any name Bun knows.
      for (const name of [...modules, 'a.test.ts', 'helper.mts', 'o.test.json', 'p.test.d.txt']) {
        writeFileSync(at(name), '');
      }
      expect(findTestFiles(root)).toEqual([at('a.test.ts')]);
      expect(findBunOnlyTestFiles(root)).toEqual(modules.map(at));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds no such file in this repository', () => {
    expect(findBunOnlyTestFiles(resolve(import.meta.dirname, '../../..'))).toEqual([]);
  });
});
