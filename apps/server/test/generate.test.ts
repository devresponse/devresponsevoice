// The generated client compiles (brief F4, "Done when"), the startup check, discovery, the
// configuration and the OpenAPI breaking-change check.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRouter, defineRoute, jsonResponse } from '@devresponse/voice-api-kit';
import { ConfigError, checkEnv, createLogger, discoverEnv, findRepoRoot, listPackages } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from '@hono/zod-openapi';
import ts from 'typescript';
import { type AppConfig, buildEdgeApp } from '../src/app.ts';
import { clientFiles } from '../src/client.ts';
import { discoverJobs, discoverRouters, discoverRunbooks, servicePackages } from '../src/discovery.ts';
import { buildDocument, documentText } from '../src/document.ts';
import { openapiCheck } from '../src/openapi-check.ts';
import { breakingChanges, type OpenApiLike } from '../src/openapi-diff.ts';

const silentLogger = createLogger({ write: () => {} });
const REPO_ROOT = findRepoRoot();

// The made-up values the smoke and image checks start the server with (toolchain/ci/src/env.ts).
// A package that declares a required variable adds its placeholder there, once, and these tests
// build on the same values, so they ask only for what each test is about.
const CHECK_VALUES = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/server/check-env.json'), 'utf8')) as Record<
  string,
  string
>;

const CONFIG: AppConfig = {
  KIT_URL: 'http://kit.invalid',
  VOICE_OPERATOR_ORG_ID: undefined,
  VOICE_PLATFORM_TRUNK_NAME: undefined,
  CHAT_ON_EDGE: true,
  VOICE_UI_ORIGIN: undefined,
  API_BROWSER_ORIGINS: [],
  VOICE_PUBLIC_ORIGIN: undefined,
  API_RATE_LIMIT_PER_MINUTE: 600,
  API_IDEMPOTENCY_WINDOW_SECONDS: 86_400,
  API_BODY_LIMIT_BYTES: 1_000_000,
  CALL_TOKEN_KEYS: `check:${'0'.repeat(43)}`,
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

  it('finds the service packages of the repository, this one included, and not the toolchain', () => {
    const paths = servicePackages().map((pkg) => pkg.path);
    expect(paths).toContain('apps/server');
    expect(paths).toContain('packages/api-kit');
    expect(paths.some((path) => path.startsWith('toolchain/'))).toBe(false);
  });

  it("finds this repository's runbooks and routers", async () => {
    const packages = servicePackages();
    expect(discoverRunbooks(packages)).toContain('apps/server/runbook.md');
    expect(await discoverRouters(packages)).toBeDefined();
  });

  it('finds routes and jobs in conventional files, and refuses bad ones', async () => {
    const root = fixture({
      'package.json': JSON.stringify({ workspaces: ['packages/*', 'toolchain/*'] }),
      'packages/a/package.json': JSON.stringify({ name: '@devresponse/voice-a' }),
      'packages/a/src/jobs.ts': 'export const jobs = [{ name: "a.sweep" }];\n',
      'packages/a/runbook.md': '# a\n',
      'packages/c/package.json': JSON.stringify({ name: '@devresponse/voice-c' }),
      'packages/c/src/routes.ts': 'export const routes = 42;\n',
      'packages/d/package.json': JSON.stringify({ name: '@devresponse/voice-d' }),
      'packages/d/src/jobs.ts': 'export const other = 1;\n',
      'toolchain/t/package.json': JSON.stringify({ name: '@devresponse/voice-t' }),
      'toolchain/t/runbook.md': '# t\n',
    });
    try {
      const packages = servicePackages(root);
      expect(packages.map((pkg) => pkg.path)).toEqual(['packages/a', 'packages/c', 'packages/d']);
      const pick = (...paths: string[]) => packages.filter((pkg) => paths.includes(pkg.path));
      expect(await discoverJobs(pick('packages/a'))).toEqual([
        { package: '@devresponse/voice-a', jobs: [{ name: 'a.sweep' }] },
      ]);
      expect(discoverRunbooks(packages, root)).toEqual(['packages/a/runbook.md']);
      await expect(discoverRouters(pick('packages/c'))).rejects.toThrow(/must export `routes`/);
      await expect(discoverJobs(pick('packages/d'))).rejects.toThrow(/must export `jobs`/);
      expect(listPackages(root).length).toBe(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the configuration', () => {
  it("asks the edge for the server's and the API's variables, with the API's defaults", async () => {
    const declared = await discoverEnv(REPO_ROOT);
    const values = checkEnv(declared, 'edge', {
      ...CHECK_VALUES,
      KIT_URL: 'https://kit.example.test',
      DATABASE_URL: 'postgres://localhost:5432/voice_check',
    }) as Record<string, unknown>;
    expect(values.KIT_URL).toBe('https://kit.example.test');
    expect(values.API_RATE_LIMIT_PER_MINUTE).toBe(600);
    expect(values.VOICE_OPERATOR_ORG_ID).toBeUndefined();
  });

  it('names every missing or invalid variable of the edge at once', async () => {
    const declared = await discoverEnv(REPO_ROOT);
    try {
      checkEnv(declared, 'edge', {
        ...CHECK_VALUES,
        KIT_URL: 'ftp://kit.example.test',
        API_RATE_LIMIT_PER_MINUTE: '0',
      });
      throw new Error('expected a ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const named = (error as ConfigError).problems.map((problem) => problem.variable);
      expect(named).toContain('KIT_URL');
      expect(named).toContain('API_RATE_LIMIT_PER_MINUTE');
    }
  });

  it('takes the kit over https, or over http only on this computer (QUESTIONS.md Q4)', async () => {
    const declared = await discoverEnv(REPO_ROOT);
    const edge = (kitUrl: string) => () =>
      checkEnv(declared, 'edge', {
        ...CHECK_VALUES,
        KIT_URL: kitUrl,
        DATABASE_URL: 'postgres://localhost:5432/voice_check',
      });
    expect(edge('https://kit.example.test')).not.toThrow();
    expect(edge('http://localhost:3000')).not.toThrow();
    expect(edge('http://127.0.0.1:3000')).not.toThrow();
    expect(edge('http://[::1]:3000')).not.toThrow();
    expect(edge('http://kit.example.test')).toThrow(ConfigError);
    expect(edge('http://localhost.example.test')).toThrow(ConfigError);
  });

  it('never asks the parser for the edge-only variables', async () => {
    const values = checkEnv(await discoverEnv(REPO_ROOT), 'parser', {}) as Record<string, unknown>;
    expect('KIT_URL' in values).toBe(false);
    expect('API_RATE_LIMIT_PER_MINUTE' in values).toBe(false);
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

  it('compares only the operations it is asked to: the check leaves out those that answer 501 (QUESTIONS.md Q9)', () => {
    const base = doc({ ...answer(object({ a: { type: 'string' } }, ['a'])) });
    const head = doc({ ...answer(object({ a: { type: ['string', 'null'] } }, ['a'])) });
    expect(breakingChanges(base, head).length).toBeGreaterThan(0);
    expect(breakingChanges(base, head, { compares: () => false })).toEqual([]);
    const asked: string[] = [];
    const changes = breakingChanges(base, head, {
      compares: (method, path) => {
        asked.push(`${method} ${path}`);
        return true;
      },
    });
    expect(changes.length).toBeGreaterThan(0);
    expect(asked).toEqual(['post /v1/things']);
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
