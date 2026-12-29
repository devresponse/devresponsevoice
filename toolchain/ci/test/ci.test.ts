import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  ALWAYS_FORWARDED,
  CHECK_ENV_FILE,
  CONTAINER_HOST,
  containerEnv,
  dockerRunArgs,
  migrateArgs,
  readCheckEnv,
  serverEnv,
} from '../src/env.ts';
import { forbiddenChanges, isGenerated, isRegeneration, notGenerated } from '../src/generated.ts';
import { changedPaths, generators, regenerationSteps } from '../src/regenerate.ts';
import {
  API_KIT_PACKAGE,
  missingRequiredScript,
  packagesWithScript,
  REQUIRED_WITH_API_KIT,
  runEverywhere,
} from '../src/scripts.ts';
import { ROLES, smokeRole, staleDatabaseHint } from '../src/smoke.ts';

const onBun = typeof process.versions.bun === 'string';

/** A scratch repository: a layout file and the given packages, each with the given scripts. */
function scratchRepo(packages: Record<string, Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'voice-ci-'));
  const layout = { packages: Object.keys(packages).map((path) => ({ path, name: `@scratch/${path}` })) };
  writeFileSync(join(root, 'workspace-layout.json'), JSON.stringify(layout));
  for (const [path, scripts] of Object.entries(packages)) {
    mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, path, 'package.json'), JSON.stringify({ name: `@scratch/${path}`, scripts }));
  }
  return root;
}

function withScratchRepo(packages: Record<string, Record<string, string>>, body: (root: string) => void): void {
  const root = scratchRepo(packages);
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('smoke', () => {
  for (const role of ROLES) {
    it(
      `starts apps/server as ${role} on this runtime`,
      async () => {
        const health = (await smokeRole(role)) as { status: string; role: string; runtime: string };
        expect(health.status).toBe('ok');
        expect(health.role).toBe(role);
        expect(health.runtime).toBe(onBun ? 'bun' : 'node');
      },
      { timeout: 20_000 },
    );
  }

  it(
    'hands the server this environment, so the server reads the pinned time zone data',
    async () => {
      // With nothing but PATH (and the database the edge opens), Bun 1.4.4 reads its built-in time
      // zone data and the server refuses to start. Node 24 has the pinned release built in, so there
      // the server starts either way.
      const database = process.env.DATABASE_URL === undefined ? {} : { DATABASE_URL: process.env.DATABASE_URL };
      const bare = smokeRole('edge', process.execPath, { PATH: process.env.PATH, ...database });
      if (onBun) await expect(bare).rejects.toThrow('Wrong time zone data');
      else await expect(bare).resolves.toMatchObject({ status: 'ok' });
    },
    { timeout: 20_000 },
  );
});

describe("the smoke's migrations", () => {
  it('say what to do when the database holds an earlier build of the baselines, and only then', () => {
    expect(
      staleDatabaseHint(
        'MigrationError: the migrations and the database disagree; nothing was applied:\n  db/migrations/20261229000700_knowledge_baseline.sql changed after it was applied',
      ),
    ).toContain('new, empty database');
    expect(staleDatabaseHint('  20261201000000_gone was applied but its file is gone')).toContain('DATABASE_URL');
    expect(staleDatabaseHint('connect ECONNREFUSED 127.0.0.1:5432')).toBeNull();
  });
});

describe('the environment the checks give the server', () => {
  it("starts a local server with this environment, the file where it adds a name, and the run's role and port", () => {
    const own = { PATH: '/bin', DATABASE_URL: 'postgres://ci', ROLE: 'stale', PORT: '1', GONE: undefined };
    const fromFile = { DATABASE_URL: 'postgres://file', KIT_URL: 'http://kit.test' };
    expect(serverEnv(own, fromFile, 'runner', 4321)).toEqual({
      PATH: '/bin',
      DATABASE_URL: 'postgres://ci',
      KIT_URL: 'http://kit.test',
      ROLE: 'runner',
      PORT: '4321',
    });
  });

  it("gives a container the file's names and the database address, and nothing else of this machine", () => {
    const own = { PATH: '/bin', HOME: '/root', DATABASE_URL: 'postgres://postgres@localhost:5432/postgres' };
    expect(containerEnv(own, { KIT_URL: 'http://kit.test' }, 'edge')).toEqual({
      KIT_URL: 'http://kit.test',
      DATABASE_URL: `postgres://postgres@${CONTAINER_HOST}:5432/postgres`,
      ROLE: 'edge',
    });
    expect(containerEnv({ PATH: '/bin' }, {}, 'parser')).toEqual({ ROLE: 'parser' });
    expect(containerEnv({ KIT_URL: 'http://127.0.0.1:9/x' }, { KIT_URL: 'http://kit.test' }, 'edge')).toEqual({
      KIT_URL: `http://${CONTAINER_HOST}:9/x`,
      ROLE: 'edge',
    });
    expect([...ALWAYS_FORWARDED]).toContain('DATABASE_URL');
  });

  it('passes each variable to docker run and names the host for the container', () => {
    const args = dockerRunArgs('voice:bun', { DATABASE_URL: 'postgres://x', ROLE: 'edge' });
    expect(args).toEqual([
      'run',
      '-d',
      '-e',
      'DATABASE_URL=postgres://x',
      '-e',
      'ROLE=edge',
      '--add-host',
      `${CONTAINER_HOST}:host-gateway`,
      '-p',
      '127.0.0.1::8080',
      'voice:bun',
    ]);
  });

  it("applies the migrations with the image's own pre-deploy command, on the same database", () => {
    const args = migrateArgs('voice:node', { DATABASE_URL: 'postgres://x', ROLE: 'migrate' });
    expect(args).toEqual([
      'run',
      '--rm',
      '-e',
      'DATABASE_URL=postgres://x',
      '-e',
      'ROLE=migrate',
      '--add-host',
      `${CONTAINER_HOST}:host-gateway`,
      '--entrypoint',
      'sh',
      'voice:node',
      '/app/infra/railway/migrate.sh',
    ]);
  });

  it("reads the optional file the server's owner keeps, and refuses a malformed one", () => {
    withScratchRepo({}, (root) => {
      expect(readCheckEnv(root)).toEqual({});
      mkdirSync(join(root, 'apps/server'), { recursive: true });
      writeFileSync(join(root, CHECK_ENV_FILE), JSON.stringify({ KIT_URL: 'http://kit.test' }));
      expect(readCheckEnv(root)).toEqual({ KIT_URL: 'http://kit.test' });
      writeFileSync(join(root, CHECK_ENV_FILE), JSON.stringify({ RETRIES: 3 }));
      expect(() => readCheckEnv(root)).toThrow('RETRIES must be a string');
      writeFileSync(join(root, CHECK_ENV_FILE), '[]');
      expect(() => readCheckEnv(root)).toThrow('one JSON object');
    });
  });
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
    const changed = ['bun.lock', 'packages/api-kit/openapi.json', 'modules/webhooks/service/src/index.ts'];
    expect(forbiddenChanges(changed, () => true)).toEqual(['bun.lock', 'packages/api-kit/openapi.json']);
    expect(forbiddenChanges(changed, (path) => path !== 'bun.lock')).toEqual(['packages/api-kit/openapi.json']);
    expect(forbiddenChanges(['modules/webhooks/service/src/index.ts'], () => true)).toEqual([]);
  });

  it('lets the merge bot commit generated files only, and know its own commit by them', () => {
    expect(notGenerated(['bun.lock', 'packages/api-client/package.json'])).toEqual([]);
    expect(notGenerated(['bun.lock', '.github/workflows/ci.yml'])).toEqual(['.github/workflows/ci.yml']);
    expect(isRegeneration(['bun.lock'])).toBe(true);
    expect(isRegeneration(['bun.lock', 'packages/api-kit/openapi.json', 'packages/api-client/src/a.ts'])).toBe(true);
    expect(isRegeneration(['bun.lock', 'modules/webhooks/service/package.json'])).toBe(false);
    expect(isRegeneration([])).toBe(false);
  });
});

describe('regenerate', () => {
  it('reads git status paths, skipping the source of a rename', () => {
    const porcelain = [' M bun.lock', '?? packages/api-client/src/a.ts', 'R  new.ts', 'old.ts', ''].join('\0');
    expect(changedPaths(porcelain)).toEqual(['bun.lock', 'packages/api-client/src/a.ts', 'new.ts']);
  });

  it('finds the generators by their script, in layout order, whatever packages define one', () => {
    withScratchRepo(
      {
        'apps/server': { generate: 'x' },
        'modules/webhooks/service': { test: 'x' },
        'packages/cli': { generate: 'y' },
      },
      (root) => {
        expect(generators(root)).toEqual(['apps/server', 'packages/cli']);
        expect(packagesWithScript(root, 'openapi:check')).toEqual([]);
      },
    );
  });

  it('installs again after the generators, then proves the lock is the one a release build accepts', () => {
    withScratchRepo({ 'apps/server': { generate: 'x' }, 'packages/cli': { generate: 'y' } }, (root) => {
      const install = { command: 'bun', args: ['install'], cwd: root };
      expect(regenerationSteps(root)).toEqual([
        install,
        { command: 'bun', args: ['run', 'generate'], cwd: join(root, 'apps/server') },
        { command: 'bun', args: ['run', 'generate'], cwd: join(root, 'packages/cli') },
        install,
        { command: 'bun', args: ['install', '--frozen-lockfile'], cwd: root },
      ]);
    });
    withScratchRepo({ 'modules/webhooks/service': {} }, (root) => {
      expect(regenerationSteps(root).map((step) => step.args.join(' '))).toEqual([
        'install',
        'install --frozen-lockfile',
      ]);
    });
  });
});

describe('scripts every package may define', () => {
  it('are optional until the API kit package exists', () => {
    withScratchRepo({ 'modules/webhooks/service': {} }, (root) => {
      for (const script of REQUIRED_WITH_API_KIT) expect(missingRequiredScript(root, script)).toBeNull();
      expect(runEverywhere(root, 'openapi:check')).toBe(0);
    });
  });

  it('are required from then on, so a missing or misnamed script fails the step', () => {
    expect([...REQUIRED_WITH_API_KIT]).toEqual(['generate', 'openapi:check']);
    withScratchRepo({ [API_KIT_PACKAGE]: { 'openapi-check': 'x' }, 'apps/server': {} }, (root) => {
      expect(missingRequiredScript(root, 'openapi:check')).toMatch(/No package defines "openapi:check"/);
      expect(missingRequiredScript(root, 'generate')).toMatch(/No package defines "generate"/);
      expect(missingRequiredScript(root, 'lint')).toBeNull();
      expect(() => runEverywhere(root, 'openapi:check')).toThrow('No package defines "openapi:check"');
    });
  });

  it('are satisfied by any package that defines them', () => {
    withScratchRepo({ [API_KIT_PACKAGE]: {}, 'apps/server': { 'openapi:check': 'x', generate: 'y' } }, (root) => {
      for (const script of REQUIRED_WITH_API_KIT) expect(missingRequiredScript(root, script)).toBeNull();
    });
  });
});
