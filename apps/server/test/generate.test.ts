// The generated client compiles (brief F4, "Done when"), the startup check, discovery, the
// configuration and the OpenAPI breaking-change check.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRouter, defineRoute, jsonResponse, silentLogger } from '@devresponse/voice-api-kit';
import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from '@hono/zod-openapi';
import ts from 'typescript';
import { type AppConfig, buildEdgeApp } from '../src/app.ts';
import { clientFiles } from '../src/client.ts';
import { ConfigError, loadConfig } from '../src/config.ts';
import {
  discoverEnv,
  discoverJobs,
  discoverMigrations,
  discoverRouters,
  discoverRunbooks,
  productPackages,
  REPO_ROOT,
} from '../src/discovery.ts';
import { buildDocument, documentText } from '../src/document.ts';
import { EnvSchema as ServerEnvSchema } from '../src/env.ts';
import { openapiCheck } from '../src/openapi-check.ts';
import { breakingChanges, type OpenApiLike } from '../src/openapi-diff.ts';

const CONFIG: AppConfig = {
  KIT_URL: 'http://kit.invalid',
  API_RATE_LIMIT_PER_MINUTE: 600,
  API_IDEMPOTENCY_WINDOW_SECONDS: 86_400,
  API_BODY_LIMIT_BYTES: 1_000_000,
};

describe('the generated client', () => {
  it('compiles, and types a call', async () => {
    const document = await buildDocument();
    // Inside apps/server, so `openapi-fetch` resolves from this package's dependencies.
    const dir = mkdtempSync(join(REPO_ROOT, 'apps/server/.client-check-'));
    try {
      for (const [path, content] of Object.entries(await clientFiles(document))) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      // One folder deeper than packages/api-client, so the base config is one more `..` away.
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({ extends: '../../../tsconfig.base.json', include: ['src'] }),
      );
      writeFileSync(
        join(dir, 'src/use.ts'),
        [
          "import { createVoiceClient } from './index.ts';",
          "const client = createVoiceClient({ baseUrl: 'http://voice.test', token: () => 'token' });",
          "const { data } = await client.GET('/v1/agents/{id}', { params: { path: { id: 'agt_1' } } });",
          'export const name: string | undefined = data?.name;',
          '',
        ].join('\n'),
      );
      const config = ts.getParsedCommandLineOfConfigFile(
        join(dir, 'tsconfig.json'),
        {},
        {
          ...ts.sys,
          onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
          },
        },
      );
      expect(config).toBeDefined();
      if (config === undefined) return;
      expect(config.errors).toEqual([]);
      const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true });
      const problems = ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      expect(problems.join('\n')).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the document as stable two-space JSON', async () => {
    const text = documentText(await buildDocument());
    expect(text.endsWith('}\n')).toBe(true);
    expect(documentText(JSON.parse(text))).toBe(text);
  });
});

describe('the startup check', () => {
  it('refuses to build the edge with a route the document does not declare', () => {
    const router = createRouter();
    router.get('/v1/agents/hidden', (c) => c.text('x'));
    expect(() => buildEdgeApp({ config: CONFIG, routers: [router], logger: silentLogger })).toThrow(
      /not in \/v1\/openapi\.json[\s\S]*GET \/v1\/agents\/hidden/,
    );
  });

  it('builds the edge with only declared routes, and serves /healthz', async () => {
    const { app } = buildEdgeApp({ config: CONFIG, logger: silentLogger });
    const response = await app.fetch(new Request('http://voice.test/healthz'));
    expect(response.status).toBe(200);
  });

  it('refuses a route outside the contracts route groups', () => {
    expect(() =>
      defineRoute(
        { group: 'agents' },
        { method: 'get', path: '/v1/unknown', responses: { 200: jsonResponse(z.object({}), 'x') } },
      ),
    ).toThrow(/no group/);
  });
});

describe('discovery', () => {
  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'voice-discovery-'));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  }

  it('finds the product packages of the repository, this one included', () => {
    const names = productPackages().map((pkg) => pkg.name);
    expect(names).toContain('@devresponse/voice-server');
    expect(names).toContain('@devresponse/voice-api-kit');
  });

  it("finds this repository's env schemas and runbooks", async () => {
    const packages = productPackages();
    const env = await discoverEnv(packages);
    expect(env.map((found) => found.package)).toContain('@devresponse/voice-server');
    expect(discoverRunbooks(packages)).toContain('apps/server/runbook.md');
    expect(await discoverRouters(packages)).toBeDefined();
  });

  it('finds routes, jobs, env and migrations in conventional files, and refuses bad ones', async () => {
    const root = fixture({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/a/package.json': JSON.stringify({ name: '@devresponse/voice-a' }),
      'packages/a/src/jobs.ts': 'export const jobs = [{ name: "a.sweep" }];\n',
      'packages/a/migrations/20261208120000_a_create_things.sql': 'select 1;\n',
      'packages/a/runbook.md': '# a\n',
      'packages/b/package.json': JSON.stringify({ name: '@devresponse/voice-b' }),
      'packages/b/migrations/20261201000000_b_first.sql': 'select 1;\n',
      'packages/c/package.json': JSON.stringify({ name: '@devresponse/voice-c' }),
      'packages/c/src/routes.ts': 'export const routes = 42;\n',
      'packages/d/package.json': JSON.stringify({ name: '@devresponse/voice-d' }),
      'packages/d/src/env.ts': 'export const Env = {};\n',
      'packages/e/package.json': JSON.stringify({ name: '@devresponse/voice-e' }),
      'packages/e/migrations/2026_e_bad.sql': 'select 1;\n',
    });
    try {
      const packages = productPackages(root);
      expect(packages.map((pkg) => pkg.path)).toEqual([
        'packages/a',
        'packages/b',
        'packages/c',
        'packages/d',
        'packages/e',
      ]);
      const pick = (...paths: string[]) => packages.filter((pkg) => paths.includes(pkg.path));
      expect(await discoverJobs(pick('packages/a'))).toEqual([
        { package: '@devresponse/voice-a', jobs: [{ name: 'a.sweep' }] },
      ]);
      expect(discoverMigrations(pick('packages/a', 'packages/b'), root).map((m) => m.name)).toEqual([
        '20261201000000_b_first.sql',
        '20261208120000_a_create_things.sql',
      ]);
      expect(discoverRunbooks(packages, root)).toEqual(['packages/a/runbook.md']);
      await expect(discoverRouters(pick('packages/c'))).rejects.toThrow(/must export `routes`/);
      await expect(discoverEnv(pick('packages/d'))).rejects.toThrow(/must export `EnvSchema`/);
      expect(() => discoverMigrations(pick('packages/e'), root)).toThrow(/rule 5/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the configuration', () => {
  const env = [{ package: '@devresponse/voice-server', schema: ServerEnvSchema }];

  it('parses every schema and lists every problem at once', () => {
    expect(loadConfig(env, { KIT_URL: 'https://kit.example.test' })).toEqual({ KIT_URL: 'https://kit.example.test' });
    try {
      loadConfig(env, { KIT_URL: 'not a url' });
      throw new Error('expected a ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems.join('\n')).toContain('KIT_URL');
    }
  });

  it('refuses two packages declaring the same variable', () => {
    expect(() => loadConfig([...env, { package: 'other', schema: ServerEnvSchema }], {})).toThrow(/both/);
  });
});

describe('the OpenAPI breaking-change check', () => {
  const doc = (operation: Record<string, unknown>, schemas: Record<string, unknown> = {}): OpenApiLike =>
    ({ paths: { '/v1/things': { post: operation } }, components: { schemas } }) as OpenApiLike;
  const body = (schema: unknown) => ({ requestBody: { content: { 'application/json': { schema } } } });
  const answer = (schema: unknown) => ({ responses: { '200': { content: { 'application/json': { schema } } } } });
  const object = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
  });

  it('allows additions', () => {
    const base = doc({ ...answer(object({ a: { type: 'string' } }, ['a'])) });
    const head = doc({
      ...body(object({ b: { type: 'string' } })),
      ...answer(object({ a: { type: 'string' }, c: { type: 'string' } }, ['a', 'c'])),
    });
    expect(breakingChanges(base, head)).toEqual([]);
  });

  it('reports a removed operation, a new required field and a removed response field', () => {
    const base: OpenApiLike = {
      paths: {
        '/v1/things': {
          post: { ...body(object({ a: { type: 'string' } })), ...answer(object({ x: { type: 'string' } }, ['x'])) },
        },
        '/v1/old': { get: answer({ type: 'string' }) },
      },
    };
    const head: OpenApiLike = {
      paths: {
        '/v1/things': {
          post: { ...body(object({ a: { type: 'string' }, b: { type: 'string' } }, ['b'])), ...answer(object({})) },
        },
      },
    };
    const changes = breakingChanges(base, head).join('\n');
    expect(changes).toContain('GET /v1/old: removed');
    expect(changes).toMatch(/b.*required/);
    expect(changes).toMatch(/x/);
  });

  it('reports a narrower request type and a removed request enum value, through $ref', () => {
    const base = doc(body({ $ref: '#/components/schemas/T' }), {
      T: object({ kind: { type: 'string', enum: ['a', 'b'] }, n: { type: ['integer', 'string'] } }),
    });
    const head = doc(body({ $ref: '#/components/schemas/T' }), {
      T: object({ kind: { type: 'string', enum: ['a'] }, n: { type: 'integer' } }),
    });
    expect(breakingChanges(base, head).length).toBeGreaterThanOrEqual(2);
  });

  it('passes against the committed document when there is none, and against itself', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'voice-openapi-'));
    try {
      expect((await openapiCheck(empty)).ok).toBe(true);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
    const document = (await buildDocument()) as unknown as OpenApiLike;
    expect(breakingChanges(document, document)).toEqual([]);
  });
});
