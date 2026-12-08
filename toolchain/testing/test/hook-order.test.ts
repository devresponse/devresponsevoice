// The order of a file's top-level hooks, the same on both runtimes (README, "Where the runtimes
// differ"). Node 24's node:test starts each top-level `before` hook as soon as it is registered;
// src/node.ts chains them, so they run one after another in the order they were registered, as on Bun.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { HOOK_FAILURE_MARKS, HOOK_FAILURE_VARIABLE } from './fixtures/hook-failure.fixture.ts';

const order: string[] = [];
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

beforeAll(async () => {
  order.push('first:start');
  await pause(40);
  order.push('first:end');
});

beforeAll(() => {
  order.push('second');
});

beforeAll(async () => {
  order.push('third:start');
  await pause(5);
  order.push('third:end');
});

afterAll(async () => {
  order.push('after:start');
  await pause(20);
  order.push('after:end');
});

afterAll(() => {
  expect(order.slice(-2)).toEqual(['after:start', 'after:end']);
});

describe('top-level beforeAll hooks', () => {
  beforeAll(() => {
    order.push('describe');
  });

  it("run one after another, in the order they were registered, before the describe's own", () => {
    expect(order).toEqual(['first:start', 'first:end', 'second', 'third:start', 'third:end', 'describe']);
  });

  it(
    'stop at the first that fails: the later ones and the tests never run, and afterAll still does',
    () => {
      const fixture = resolve(import.meta.dirname, 'fixtures/hook-failure.fixture.ts');
      const onBun = typeof process.versions.bun === 'string';
      // As in testing.test.ts: a child that inherits NODE_TEST_CONTEXT reports to its parent instead
      // of setting its own exit code. The child here is a run of its own.
      const { NODE_TEST_CONTEXT: _parentRun, ...env } = process.env;
      const result = spawnSync(process.execPath, onBun ? ['test', fixture] : ['--test', fixture], {
        cwd: import.meta.dirname,
        env: { ...env, [HOOK_FAILURE_VARIABLE]: '1' },
        encoding: 'utf8',
      });
      const output = `${result.stdout}${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('the first hook fails');
      expect(output).not.toContain(HOOK_FAILURE_MARKS.second);
      expect(output).not.toContain(HOOK_FAILURE_MARKS.test);
      expect(output).toContain(HOOK_FAILURE_MARKS.after);
    },
    { timeout: 30_000 },
  );
});
