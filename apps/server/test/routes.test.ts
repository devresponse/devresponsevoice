// The scope test over every route (brief F4) and the check that /v1/openapi.json covers every
// endpoint design 10.4 and 14.6 name.

import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CALL_ROUTE_CATALOG,
  CHAT_ROUTE_CATALOG,
  callRouteKindForPath,
  callRouteMeta,
  createCallTokens,
  QR_ROUTE_CATALOG,
  ROUTE_CATALOG,
  voiceRouteMeta,
} from '@devresponse/voice-api-kit';
import {
  ACT_AS_WRITES,
  CALL_TOKEN_ALGORITHM,
  type KitCaller,
  ROUTE_GROUPS,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  type ScopeRule,
  Secret,
  VOICE_PERMISSIONS,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { createLogger, findRepoRoot } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { buildEdgeApp } from '../src/app.ts';
import { buildDocument } from '../src/document.ts';

const document = await buildDocument();
/** The `x-voice-scope` extension defineRoute puts on each operation. */
interface VoiceScopeExtension {
  group: string;
  rule: ScopeRule;
  act_as: boolean;
  act_as_rule: ScopeRule | null;
}

const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;

interface Operation {
  method: RouteMethod;
  path: string;
  operation: Record<string, unknown>;
}

const operations: Operation[] = Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
  METHODS.filter((method) => (item as Record<string, unknown>)[method] !== undefined).map((method) => ({
    method: method.toUpperCase() as RouteMethod,
    path,
    operation: (item as Record<string, Record<string, unknown>>)[method] as Record<string, unknown>,
  })),
);

/** The /v1 operations: each is in a route group of the contracts, with its scope (10.4). */
const v1Operations = operations.filter((op) => op.path.startsWith('/v1/'));
/** The routes a call reaches outside /v1: vendors' webhooks and the tool server (10.1, 10.3, 10.8). */
const callOperations = operations.filter((op) => !/^\/(?:v1|chat|q)\//.test(op.path));
/** The public chat's routes (21.3). */
const chatOperations = operations.filter((op) => op.path.startsWith('/chat/'));

/** A configuration for the edge, with made-up keys (no secret is real). */
function edgeConfig(callTokenKeys: string) {
  return {
    KIT_URL: 'http://kit.invalid',
    VOICE_OPERATOR_ORG_ID: undefined,
    VOICE_PLATFORM_TRUNK_NAME: undefined,
    CHAT_ON_EDGE: true,
    VOICE_UI_ORIGIN: undefined,
    API_BROWSER_ORIGINS: [],
    VOICE_PUBLIC_ORIGIN: undefined,
    API_RATE_LIMIT_PER_MINUTE: 1_000_000,
    API_IDEMPOTENCY_WINDOW_SECONDS: 60,
    API_BODY_LIMIT_BYTES: 1_000_000,
    CALL_TOKEN_KEYS: callTokenKeys,
  };
}
// Made at run time, so no secret-looking literal sits in the file (AGENTS.md "Secrets and data").
const CALL_TOKEN_SECRET = 'c'.repeat(43);

function normalise(path: string): string {
  return path.replace(/\{[^}]*\}/g, '{}');
}

/**
 * The endpoints a design section names, such as `GET/PATCH /v1/ops/orgs/{id}` or `POST …/a\|b`. A
 * `…/x` continues the line's resource: `…/{id}/x` from its collection, `…/x` from one item of it.
 */
function designEndpoints(from: string, to: string): string[] {
  const text = readFileSync(join(findRepoRoot(), 'docs/design/devresponse-voice-design.md'), 'utf8');
  const start = text.indexOf(`\n### ${from} `);
  const end = text.indexOf(`\n### ${to} `, start);
  const out = new Set<string>();
  const pattern =
    /\b((?:GET|POST|PUT|PATCH|DELETE)(?:\/(?:GET|POST|PUT|PATCH|DELETE))*) ((?:\/v1|…)(?:\{[^}]*\}|[^\s`,;)?{])*)/g;
  for (const line of text.slice(start, end).split('\n')) {
    let collection: string | null = null;
    for (const match of line.matchAll(pattern)) {
      const methods = (match[1] ?? '').split('/');
      let path = match[2] ?? '';
      if (path.startsWith('…')) {
        if (collection === null) continue;
        const rest = path.slice(1);
        path = rest.startsWith('/{') ? `${collection}${rest}` : `${collection}/{}${rest}`;
      } else {
        collection ??= path.split('/{')[0] ?? path;
      }
      const last = path.split('/').pop() ?? '';
      const base = path.slice(0, path.length - last.length);
      for (const leaf of last.split('\\|')) {
        for (const method of methods) out.add(`${method} ${normalise(`${base}${leaf}`)}`);
      }
    }
  }
  return [...out].sort();
}

describe('the OpenAPI document', () => {
  const declared = new Set(operations.map((op) => `${op.method} ${normalise(op.path)}`));

  it('declares every endpoint design 10.4 names', () => {
    const named = designEndpoints('10.4', '10.5');
    expect(named.length).toBeGreaterThan(60);
    expect(named.filter((endpoint) => !declared.has(endpoint))).toEqual([]);
  });

  it('declares every endpoint design 14.6 names', () => {
    const named = designEndpoints('14.6', '14.7');
    expect(named.length).toBeGreaterThan(10);
    // Credits are paid in advance, so there is no overage to cap (docs/design/billing-design.md, section 12).
    const gone = new Set(['PUT /v1/billing/cap']);
    expect(named.filter((endpoint) => !declared.has(endpoint) && !gone.has(endpoint))).toEqual([]);
  });

  it('has a route in every route group of the contracts', () => {
    const groups = new Set(v1Operations.map((op) => routeGroupForPath(op.path)));
    expect(ROUTE_GROUPS.filter((group) => !groups.has(group))).toEqual([]);
  });

  it('gives every operation a unique operationId', () => {
    const ids = operations.map((op) => op.operation.operationId);
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('declares every endpoint design 21.4 names', () => {
    const named = designEndpoints('21.4', '21.5');
    expect(named.length).toBeGreaterThanOrEqual(12);
    expect(named.filter((endpoint) => !declared.has(endpoint))).toEqual([]);
  });

  it('declares every endpoint design 22.3 names', () => {
    const named = designEndpoints('22.3', '22.4');
    expect(named.length).toBe(9);
    expect(named.filter((endpoint) => !declared.has(endpoint))).toEqual([]);
  });

  it('declares every catalog route', () => {
    for (const route of [...ROUTE_CATALOG, ...CALL_ROUTE_CATALOG, ...CHAT_ROUTE_CATALOG, ...QR_ROUTE_CATALOG]) {
      expect(declared.has(`${route.method.toUpperCase()} ${normalise(route.path)}`)).toBe(true);
    }
  });

  it('routes only /v1, /hooks, /mcp, /tools, /chat/v1 and /q (10.8, 21.3, 22.2)', () => {
    expect(v1Operations.length).toBeGreaterThan(60);
    expect(callOperations.map((op) => `${op.method} ${op.path}`).sort()).toEqual([
      'POST /hooks/billing/{provider}',
      'POST /hooks/chat/{routeToken}',
      'POST /hooks/elevenlabs/{routeToken}/{kind}',
      'POST /hooks/email/{routeToken}',
      'POST /hooks/openai/{routeToken}',
      'POST /hooks/telnyx/{routeToken}/{kind}',
      'POST /hooks/twilio/{routeToken}/{kind}',
      'POST /hooks/ultravox/{routeToken}',
      'POST /mcp',
      'POST /tools/{name}',
    ]);
    expect(chatOperations.map((op) => `${op.method} ${op.path}`).sort()).toEqual([
      'GET /chat/v1/assets/{file}',
      'GET /chat/v1/frame/{key}',
      'GET /chat/v1/loader.js',
      'GET /chat/v1/messages',
      'GET /chat/v1/widgets/{key}',
      'POST /chat/v1/messages',
      'POST /chat/v1/messages/{id}/rating',
      'POST /chat/v1/requests',
      'POST /chat/v1/sessions',
    ]);
    const scans = operations.filter((op) => op.path.startsWith('/q/'));
    expect(scans.map((op) => [op.method, op.path, op.operation['x-voice-auth'], op.operation.security])).toEqual([
      ['GET', '/q/{slug}', { kind: 'none' }, []],
    ]);
  });
});

describe('scopes over all routes', () => {
  it("declares each operation's scope exactly as the contracts give it", () => {
    for (const { method, path, operation } of v1Operations) {
      const group = routeGroupForPath(path);
      expect(group).not.toBeNull();
      if (group === null) continue;
      const scope = operation['x-voice-scope'] as VoiceScopeExtension;
      expect(scope.group).toBe(group);
      expect(scope.rule).toEqual(requiredScope(method, group));
      expect(scope.act_as_rule).toEqual(requiredScope(method, group, { actAs: true, path }));
      expect(operation.security).toEqual([{ kitToken: [] }]);
    }
  });

  it('marks act-as writes allowed only for the endpoints ACT_AS_WRITES lists, in listed_writes groups', () => {
    for (const [group, endpoints] of Object.entries(ACT_AS_WRITES)) {
      for (const endpoint of endpoints ?? []) {
        const found = operations.find((op) => op.method === endpoint.method && op.path === endpoint.path);
        expect(found).toBeDefined();
        expect((found?.operation['x-voice-scope'] as VoiceScopeExtension | undefined)?.act_as_rule).toBeTruthy();
        expect(routeGroupForPath(endpoint.path)).toBe(group);
      }
    }
  });

  it('keeps the meta on every catalog route object', () => {
    for (const route of ROUTE_CATALOG) expect(voiceRouteMeta(route)).toBeDefined();
  });

  it('answers each route 403 without its permissions and 501 with them', async () => {
    const callers: Record<string, KitCaller> = {};
    const token = (permissions: readonly VoicePermission[], org = 'org_devresponse') => {
      const name = `${org}:${permissions.join(',')}`;
      callers[name] = {
        userId: 'user_1',
        orgId: org,
        permissions: [...permissions],
        source: { kind: 'api_key', id: name },
        tokenId: 'tok_1',
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 600_000),
      };
      return name;
    };
    const none = token([]);
    const all = token(VOICE_PERMISSIONS);
    const { app } = buildEdgeApp({
      config: edgeConfig(`k1:${CALL_TOKEN_SECRET}`),
      verifier: {
        verify: async (value) => {
          const found = callers[value];
          if (found === undefined) throw new Error('unknown');
          return found;
        },
      },
      logger: createLogger({ write: () => {} }),
    });
    for (const { method, path } of v1Operations) {
      const group = routeGroupForPath(path);
      expect(group).not.toBeNull();
      if (group === null || method === 'HEAD') continue;
      const concrete = path.replace(/\{[^}]+\}/g, 'x_1');
      const send = (bearer: string) =>
        app.fetch(
          new Request(`http://voice.test${concrete}`, {
            method,
            headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': `${method}${concrete}` },
          }),
        );
      const rule = requiredScope(method, group);
      if (rule?.kind !== 'token') {
        const denied = await send(none);
        expect([method, path, denied.status]).toEqual([method, path, 403]);
        await denied.body?.cancel();
      }
      const allowed = await send(all);
      // Built-in routes answer; the rest answer 501 or, with no body, 422 from validation first.
      expect([method, path, [200, 422, 501].includes(allowed.status)]).toEqual([method, path, true]);
      await allowed.body?.cancel();
    }
  });
});

describe('the public chat (21.3)', () => {
  it('declares each route with its own auth, never a kit token or a scope', () => {
    for (const { method, path, operation } of chatOperations) {
      const session = /^\/chat\/v1\/(?:messages|requests)/.test(path);
      expect(operation['x-voice-scope']).toBeUndefined();
      expect([method, path, operation['x-voice-auth'], operation.security]).toEqual([
        method,
        path,
        { kind: session ? 'chat_session' : 'none' },
        session ? [{ chatSession: [] }] : [],
      ]);
    }
  });
});

describe('webhooks and tools (10.1, 10.3)', () => {
  it('declares each with its own auth, never a kit token or a scope', () => {
    for (const { path, operation } of callOperations) {
      const kind = callRouteKindForPath(path);
      expect([path, kind]).not.toEqual([path, null]);
      expect(operation['x-voice-scope']).toBeUndefined();
      if (kind === 'hook') {
        // The handler checks the vendor's signature with the credential the route token names.
        expect([path, operation['x-voice-auth'], operation.security]).toEqual([path, { kind: 'vendor_signature' }, []]);
      } else {
        expect([path, operation['x-voice-auth'], operation.security]).toEqual([
          path,
          { kind: 'call_token' },
          [{ callToken: [] }],
        ]);
      }
    }
    expect(document.components?.securitySchemes?.callToken).toMatchObject({ type: 'http', scheme: 'bearer' });
  });

  it('keeps the meta on every call route object', () => {
    for (const route of CALL_ROUTE_CATALOG) expect(callRouteMeta(route)?.path).toBe(route.path);
  });

  it('answers webhooks 501 until they are built, and tools 401 without a valid call token', async () => {
    const now = new Date('2026-12-09T12:00:00Z');
    const { app } = buildEdgeApp({
      config: edgeConfig(`k2:${CALL_TOKEN_SECRET}`),
      now: () => now,
      logger: createLogger({ write: () => {} }),
    });
    const tokens = createCallTokens({ keys: [{ kid: 'k2', secret: new Secret(CALL_TOKEN_SECRET) }], now: () => now });
    const iat = Math.floor(now.getTime() / 1000);
    const valid = await tokens.sign({
      call: 'call_1',
      org: 'org_devresponse',
      agent: 'agent_1',
      direction: 'inbound',
      tools: ['getOrgHours'],
      iat,
      exp: iat + 600,
    });
    const post = (path: string, headers: Record<string, string> = {}) =>
      app.fetch(new Request(`http://voice.test${path}`, { method: 'POST', headers, body: '{}' }));

    for (const { path } of callOperations) {
      const concrete = path
        .replace('{routeToken}', 'rt_1')
        .replace('{name}', 'getOrgHours')
        .replace('{kind}', path.startsWith('/hooks/elevenlabs/') ? 'post-call' : 'sms')
        .replace('{provider}', 'stripe');
      if (callRouteKindForPath(path) === 'hook') {
        const answer = await post(concrete);
        expect([path, answer.status]).toEqual([path, 501]);
        await answer.body?.cancel();
        continue;
      }
      const missing = await post(concrete);
      expect([path, missing.status]).toEqual([path, 401]);
      expect(missing.headers.get('www-authenticate')).toContain('Bearer');
      await missing.body?.cancel();
      const forged = await post(concrete, { authorization: `Bearer ${valid.slice(0, -2)}xx` });
      expect([path, forged.status]).toEqual([path, 401]);
      await forged.body?.cancel();
      const allowed = await post(concrete, { authorization: `Bearer ${valid}` });
      expect([path, allowed.status]).toEqual([path, 501]);
      await allowed.body?.cancel();
    }
    // The token the edge accepted is the contracts' kind: HS256, with the key named in its header.
    const header = JSON.parse(Buffer.from(valid.split('.')[0] ?? '', 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: CALL_TOKEN_ALGORITHM, typ: 'JWT', kid: 'k2' });
  });
});
