import { resolve } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import { forbiddenChanges, isGenerated } from '../src/generated.ts';
import { changedPaths, generators } from '../src/regenerate.ts';
import { packagesWithScript } from '../src/scripts.ts';
import { ROLES, smokeRole } from '../src/smoke.ts';

const repo = resolve(import.meta.dirname, '../../..');

describe('smoke', () => {
  for (const role of ROLES) {
    it(
      `starts apps/server as ${role} on this runtime`,
      async () => {
        const health = (await smokeRole(role)) as { status: string; role: string; runtime: string };
        expect(health.status).toBe('ok');
        expect(health.role).toBe(role);
        expect(health.runtime).toBe(typeof process.versions.bun === 'string' ? 'bun' : 'node');
      },
      { timeout: 20_000 },
    );
  }
});

describe('generated files', () => {
  it('knows the lock file, every OpenAPI document and the API client', () => {
    expect(isGenerated('bun.lock')).toBe(true);
    expect(isGenerated('openapi.json')).toBe(true);
    expect(isGenerated('packages/api-kit/openapi.json')).toBe(true);
    expect(isGenerated('packages/api-client/src/schema.ts')).toBe(true);
    expect(isGenerated('packages/api-clientele/x.ts')).toBe(false);
    expect(isGenerated('packages/contracts/src/bun.lock.ts')).toBe(false);
  });

  it('refuses generated files in a pull request, except the first lock file', () => {
    const changed = ['bun.lock', 'packages/api-kit/openapi.json', 'packages/events/src/index.ts'];
    expect(forbiddenChanges(changed, () => true)).toEqual(['bun.lock', 'packages/api-kit/openapi.json']);
    expect(forbiddenChanges(changed, (path) => path !== 'bun.lock')).toEqual(['packages/api-kit/openapi.json']);
    expect(forbiddenChanges(['packages/events/src/index.ts'], () => true)).toEqual([]);
  });
});

describe('regenerate', () => {
  it('reads git status paths, skipping the source of a rename', () => {
    const porcelain = [' M bun.lock', '?? packages/api-client/src/a.ts', 'R  new.ts', 'old.ts', ''].join('\0');
    expect(changedPaths(porcelain)).toEqual(['bun.lock', 'packages/api-client/src/a.ts', 'new.ts']);
  });

  it('finds no generators until F4 adds the OpenAPI document', () => {
    expect(generators(repo)).toEqual([]);
    expect(packagesWithScript(repo, 'openapi:check')).toEqual([]);
  });
});
