// The scope test over every route (brief F4) and the check that /v1/openapi.json covers every
// endpoint design 10.4 and 14.6 name.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTE_CATALOG, voiceRouteMeta } from '@devresponse/voice-api-kit';
import {
  ACT_AS_WRITES,
  type KitCaller,
  ROUTE_GROUPS,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  type ScopeRule,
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
    expect(named.filter((endpoint) => !declared.has(endpoint))).toEqual([]);
  });

  it('has a route in every route group of the contracts', () => {
    const groups = new Set(operations.map((op) => routeGroupForPath(op.path)));
    expect(ROUTE_GROUPS.filter((group) => !groups.has(group))).toEqual([]);
  });

  it('gives every operation a unique operationId', () => {
    const ids = operations.map((op) => op.operation.operationId);
    expect(ids.every((id) => typeof id === 'string')).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('declares every catalog route', () => {
    for (const route of ROUTE_CATALOG) {
      expect(declared.has(`${route.method.toUpperCase()} ${normalise(route.path)}`)).toBe(true);
    }
  });
});

describe('scopes over all routes', () => {
  it("declares each operation's scope exactly as the contracts give it", () => {
    for (const { method, path, operation } of operations) {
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
      config: {
        KIT_URL: 'http://kit.invalid',
        VOICE_OPERATOR_ORG_ID: undefined,
        VOICE_UI_ORIGIN: undefined,
        VOICE_PUBLIC_ORIGIN: undefined,
        API_RATE_LIMIT_PER_MINUTE: 1_000_000,
        API_IDEMPOTENCY_WINDOW_SECONDS: 60,
        API_BODY_LIMIT_BYTES: 1_000_000,
      },
      verifier: {
        verify: async (value) => {
          const found = callers[value];
          if (found === undefined) throw new Error('unknown');
          return found;
        },
      },
      logger: createLogger({ write: () => {} }),
    });
    for (const { method, path } of operations) {
      const group = routeGroupForPath(path);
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
