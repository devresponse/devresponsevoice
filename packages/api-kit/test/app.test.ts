import { describe, expect, it } from '@devresponse/voice-testing';
import { createRouter, honoPath, undeclaredRoutes } from '../src/app.ts';
import { type AuditedRequest, catalogPath } from '../src/audit.ts';
import { org } from '../src/catalog/index.ts';
import { assertIfMatch, etagOf } from '../src/etag.ts';
import { MemoryIdempotencyStore } from '../src/idempotency.ts';
import { decodeCursor, encodeCursor } from '../src/paging.ts';
import { ApiProblem } from '../src/problem.ts';
import { jsonResponse } from '../src/route.ts';
import { caller, memoryLogger, NOW, OPERATOR_ORG, ORG, request, testApp } from './helpers.ts';

const AGENT = {
  id: 'agt_1',
  name: 'Front desk',
  voices: {},
  languages: ['en'],
  greeting: { text: 'Hello', upload_id: null, play: 'tts' },
  instructions: null,
  transfer_targets: [],
  paused: false,
  created_at: '2026-12-08T12:00:00.000Z',
  updated_at: '2026-12-08T12:00:00.000Z',
};

/** A router implementing a few agent routes, the way a domain package's `routes.ts` does. */
function agentRouter(counter: { creates: number; fail?: boolean }) {
  const router = createRouter();
  router.openapi(org.listAgents, (c) => {
    const { limit, cursor } = c.req.valid('query');
    return c.json({ items: [{ ...AGENT, name: `limit ${limit}` }], next_cursor: cursor ?? null }, 200);
  });
  router.openapi(org.createAgent, (c) => {
    counter.creates += 1;
    if (counter.fail === true) throw new Error('database down');
    const body = c.req.valid('json');
    return c.json({ ...AGENT, id: `agt_${counter.creates}`, name: body.name }, 201);
  });
  router.openapi(org.getAgent, (c) => c.json({ ...AGENT, id: c.req.valid('param').id }, 200));
  router.openapi(org.patchAgent, (c) => {
    assertIfMatch(c, etagOf({ ...AGENT, id: c.req.valid('param').id }));
    return c.json(AGENT, 200);
  });
  return router;
}

const CALLERS = {
  agents: caller(['voice.agents.manage']),
  calls: caller(['voice.calls.read'], { source: 'key_2' }),
  operator: caller(['voice.ops.read', 'voice.ops.manage'], { org: OPERATOR_ORG }),
};

function app(options: Parameters<typeof testApp>[1] = {}, counter = { creates: 0 }) {
  return testApp(CALLERS, { routers: [agentRouter(counter)], ...options }).app;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe('authentication', () => {
  it('answers 401 with WWW-Authenticate without a token', async () => {
    const response = await app().fetch(request('GET', '/v1/agents'));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    const body = await json(response);
    expect(body.code).toBe('unauthorized');
    expect(body.type).toBe('urn:devresponse:voice:problem:unauthorized');
  });

  it('answers 401 unauthorized, with error="invalid_token", for a token the verifier refuses', async () => {
    const response = await app().fetch(request('GET', '/v1/agents', { token: 'forged' }));
    expect(response.status).toBe(401);
    expect((await json(response)).code).toBe('unauthorized');
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  });
});

describe('scopes', () => {
  it('serves a route whose scope the token meets', async () => {
    const response = await app().fetch(request('GET', '/v1/agents', { token: 'agents' }));
    expect(response.status).toBe(200);
  });

  it('answers 403 and names the permissions when the token lacks them', async () => {
    const response = await app().fetch(request('GET', '/v1/agents', { token: 'calls' }));
    expect(response.status).toBe(403);
    const body = await json(response);
    expect(body.code).toBe('not_allowed');
    expect(String(body.detail)).toContain('voice.agents.manage');
  });

  it('answers 404 for a path no route group covers', async () => {
    const response = await app().fetch(request('GET', '/v1/nothing-here', { token: 'agents' }));
    expect(response.status).toBe(404);
  });

  it('answers 501 not_implemented for a declared route no package implements yet', async () => {
    const response = await app().fetch(request('GET', '/v1/calls', { token: 'calls' }));
    expect(response.status).toBe(501);
    expect((await json(response)).code).toBe('not_implemented');
  });

  it('checks the scope before answering 501', async () => {
    const response = await app().fetch(request('GET', '/v1/calls', { token: 'agents' }));
    expect(response.status).toBe(403);
  });
});

describe('DR-Act-As', () => {
  it('lets an operator read as an organization and records the use', async () => {
    const audited: AuditedRequest[] = [];
    const response = await app({ audit: { record: (entry) => void audited.push(entry) } }).fetch(
      request('GET', '/v1/agents', { token: 'operator', headers: { 'DR-Act-As': ORG } }),
    );
    expect(response.status).toBe(200);
    expect(audited).toHaveLength(1);
    expect(audited[0]?.orgId).toBe(ORG);
    expect(audited[0]?.actAs).toBe(true);
    expect(audited[0]?.caller.orgId).toBe(OPERATOR_ORG);
    expect(audited[0]?.group).toBe('agents');
    expect(audited[0]?.status).toBe(200);
    expect(audited[0]?.at).toEqual(NOW);
  });

  it('refuses act-as to a token without operator permissions', async () => {
    const response = await app().fetch(
      request('GET', '/v1/agents', { token: 'agents', headers: { 'DR-Act-As': ORG } }),
    );
    expect(response.status).toBe(403);
  });

  it('refuses an outbound write that ACT_AS_WRITES does not list', async () => {
    const response = await app().fetch(
      request('POST', '/v1/campaigns', {
        token: 'operator',
        headers: { 'DR-Act-As': ORG, 'Idempotency-Key': 'k1' },
        body: {},
      }),
    );
    expect(response.status).toBe(403);
  });

  it('allows a listed outbound write (501 until built)', async () => {
    const response = await app().fetch(
      request('POST', '/v1/campaigns/cmp_1/pause', {
        token: 'operator',
        headers: { 'DR-Act-As': ORG, 'Idempotency-Key': 'k1' },
      }),
    );
    expect(response.status).toBe(501);
  });

  it('answers 422 for an empty act-as value', async () => {
    const response = await app().fetch(
      request('GET', '/v1/agents', { token: 'operator', headers: { 'DR-Act-As': '' } }),
    );
    expect(response.status).toBe(422);
    const body = await json(response);
    expect(body.code).toBe('invalid_input');
    expect(body.errors).toEqual([{ pointer: '/headers/dr-act-as', detail: 'not an organization ID' }]);
  });
});

describe('the audit log (8 `audit_log`, 12 "Operator access")', () => {
  function audited(options: { fail?: boolean } = {}, counter: { creates: number; fail?: boolean } = { creates: 0 }) {
    const entries: AuditedRequest[] = [];
    const { logger, lines } = memoryLogger();
    const instance = app(
      {
        logger,
        audit: {
          record: async (entry) => {
            await Promise.resolve();
            if (options.fail === true) throw new Error('audit_log is down');
            entries.push(entry);
          },
        },
      },
      counter,
    );
    return { instance, entries, lines };
  }

  it('records every write once answered, with its route, parameters and status', async () => {
    const { instance, entries } = audited();
    const created = await instance.fetch(
      request('POST', '/v1/agents', {
        token: 'agents',
        headers: { 'Idempotency-Key': 'k-audit' },
        body: { name: 'Desk', languages: ['en'] },
      }),
    );
    expect(created.status).toBe(201);
    const patched = await instance.fetch(request('PATCH', '/v1/agents/agt_7', { token: 'agents', body: {} }));
    expect(patched.status).toBe(200);
    expect(entries.map((entry) => [entry.method, entry.path, entry.route, entry.params, entry.status])).toEqual([
      ['POST', '/v1/agents', '/v1/agents', {}, 201],
      ['PATCH', '/v1/agents/agt_7', '/v1/agents/{id}', { id: 'agt_7' }, 200],
    ]);
    expect(entries[0]).toMatchObject({ orgId: ORG, actAs: false, group: 'agents', at: NOW });
    expect(entries[0]?.caller.source).toEqual({ kind: 'api_key', id: 'key_1' });
  });

  it("leaves out an organization's own reads", async () => {
    const { instance, entries } = audited();
    const response = await instance.fetch(request('GET', '/v1/agents/agt_7', { token: 'agents' }));
    expect(response.status).toBe(200);
    expect(entries).toEqual([]);
  });

  it('records every /v1/ops request, reads included, even one no package answers yet', async () => {
    const { instance, entries } = audited();
    const response = await instance.fetch(request('GET', '/v1/ops/jobs', { token: 'operator' }));
    expect(response.status).toBe(501);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      orgId: OPERATOR_ORG,
      actAs: false,
      method: 'GET',
      route: '/v1/ops/jobs',
      group: 'ops.jobs',
      status: 501,
    });
  });

  it('records a write whose handler failed, with the 500 it answered', async () => {
    const { instance, entries } = audited({}, { creates: 0, fail: true });
    const response = await instance.fetch(
      request('POST', '/v1/agents', {
        token: 'agents',
        headers: { 'Idempotency-Key': 'k-fail' },
        body: { name: 'Desk', languages: ['en'] },
      }),
    );
    expect(response.status).toBe(500);
    expect(entries.map((entry) => entry.status)).toEqual([500]);
  });

  it('records a replayed write too, with no route, since the stored answer replied', async () => {
    const { instance, entries } = audited();
    const create = () =>
      request('POST', '/v1/agents', {
        token: 'agents',
        headers: { 'Idempotency-Key': 'k-replay' },
        body: { name: 'Desk', languages: ['en'] },
      });
    await instance.fetch(create());
    const replay = await instance.fetch(create());
    expect(replay.status).toBe(201);
    expect(entries.map((entry) => [entry.route, entry.status])).toEqual([
      ['/v1/agents', 201],
      [null, 201],
    ]);
    expect(entries[1]?.path).toBe('/v1/agents');
  });

  it('leaves out what authentication or the scopes refused', async () => {
    const { instance, entries } = audited();
    const refused = await instance.fetch(
      request('POST', '/v1/agents', { token: 'calls', headers: { 'Idempotency-Key': 'k-403' }, body: {} }),
    );
    expect(refused.status).toBe(403);
    const anonymous = await instance.fetch(request('POST', '/v1/agents', { body: {} }));
    expect(anonymous.status).toBe(401);
    expect(entries).toEqual([]);
  });

  it("answers 500 with none of the answer's own headers when the audit fails, and logs why", async () => {
    const { instance, entries, lines } = audited({ fail: true });
    const response = await instance.fetch(
      request('GET', '/v1/agents', { token: 'operator', headers: { 'DR-Act-As': ORG } }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect((await json(response)).code).toBe('internal_error');
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('ratelimit')).not.toBeNull();
    expect(entries).toEqual([]);
    const failure = lines.find((line) => line.msg === 'audit write failed');
    expect(failure).toMatchObject({ method: 'GET', path: '/v1/agents', status: 200 });
  });
});

describe('rate limits', () => {
  it('sends RateLimit headers and answers 429 with Retry-After past the limit', async () => {
    const instance = app({ rateLimit: { policy: { limit: 2, windowMs: 60_000 } } });
    const first = await instance.fetch(request('GET', '/v1/agents', { token: 'agents' }));
    expect(first.headers.get('ratelimit-policy')).toBe('"default";q=2;w=60');
    expect(first.headers.get('ratelimit')).toBe('"default";r=1;t=60');
    await instance.fetch(request('GET', '/v1/agents', { token: 'agents' }));
    const third = await instance.fetch(request('GET', '/v1/agents', { token: 'agents' }));
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('60');
    expect((await json(third)).code).toBe('rate_limited');
  });

  it('counts each credential separately', async () => {
    const instance = app({ rateLimit: { policy: { limit: 1, windowMs: 60_000 } } });
    await instance.fetch(request('GET', '/v1/agents', { token: 'agents' }));
    const other = await instance.fetch(request('GET', '/v1/calls', { token: 'calls' }));
    expect(other.status).not.toBe(429);
  });
});

describe('Idempotency-Key', () => {
  const create = (key: string | null, body: unknown = { name: 'Desk', languages: ['en'] }) =>
    request('POST', '/v1/agents', {
      token: 'agents',
      headers: key === null ? {} : { 'Idempotency-Key': key },
      body,
    });

  it('is required on POST', async () => {
    const response = await app().fetch(create(null));
    expect(response.status).toBe(422);
    const body = await json(response);
    expect(body.code).toBe('invalid_input');
    expect(body.errors).toEqual([{ pointer: '/headers/idempotency-key', detail: 'required' }]);
  });

  it('replays the first answer to a retry with the same key and body', async () => {
    const counter = { creates: 0 };
    const instance = app({}, counter);
    const first = await instance.fetch(create('key-1'));
    const second = await instance.fetch(create('key-1'));
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect(await second.json()).toEqual(await first.json());
    expect(counter.creates).toBe(1);
  });

  it('refuses the same key with another body', async () => {
    const instance = app();
    await instance.fetch(create('key-1'));
    const response = await instance.fetch(create('key-1', { name: 'Other', languages: ['en'] }));
    expect(response.status).toBe(422);
    const body = await json(response);
    expect(body.code).toBe('invalid_input');
    expect(JSON.stringify(body.errors)).toContain('/headers/idempotency-key');
  });

  it('refuses a retry while the first request is still running', async () => {
    const store = new MemoryIdempotencyStore();
    // A first request that claimed the key and hasn't answered yet.
    const running = {
      ...store,
      begin: () => ({ state: 'in_progress' as const }),
      complete: () => {},
      abandon: () => {},
    };
    const response = await app({ idempotency: { store: running } }).fetch(create('key-1'));
    expect(response.status).toBe(409);
    expect((await json(response)).code).toBe('conflict');
  });

  it('claims a key once per fingerprint in the store', () => {
    const store = new MemoryIdempotencyStore();
    const first = store.begin('k', 'f', 0, 1000);
    if (first.state !== 'new') throw new Error(first.state);
    expect(store.begin('k', 'f', 1, 1000).state).toBe('in_progress');
    expect(store.begin('k', 'g', 1, 1000).state).toBe('mismatch');
    store.complete('k', 'another run', { status: 201, headers: {}, body: '{}' });
    store.abandon('k', 'another run');
    expect(store.begin('k', 'f', 1, 1000).state).toBe('in_progress');
    store.complete('k', first.claim, { status: 201, headers: {}, body: '{}' });
    expect(store.begin('k', 'f', 2, 1000).state).toBe('done');
  });

  it('runs a retry again after a failure', async () => {
    const counter = { creates: 0, fail: true };
    const instance = app({}, counter);
    const first = await instance.fetch(create('key-1'));
    expect(first.status).toBe(500);
    counter.fail = false;
    const second = await instance.fetch(create('key-1'));
    expect(second.status).toBe(201);
    expect(counter.creates).toBe(2);
  });

  it('keeps answers only for the window', async () => {
    let now = NOW;
    const counter = { creates: 0 };
    const instance = testApp(CALLERS, {
      routers: [agentRouter(counter)],
      idempotency: { windowMs: 1000 },
      now: () => now,
    }).app;
    await instance.fetch(create('key-1'));
    now = new Date(NOW.getTime() + 2000);
    const again = await instance.fetch(create('key-1'));
    expect(again.headers.get('idempotent-replayed')).toBeNull();
    expect(counter.creates).toBe(2);
  });
});

describe('ETag and If-Match', () => {
  it('adds an ETag to a JSON GET and answers 304 to a matching If-None-Match', async () => {
    const instance = app();
    const first = await instance.fetch(request('GET', '/v1/agents/agt_1', { token: 'agents' }));
    const tag = first.headers.get('etag');
    expect(tag).toMatch(/^"[A-Za-z0-9_-]{27}"$/);
    const second = await instance.fetch(
      request('GET', '/v1/agents/agt_1', { token: 'agents', headers: { 'If-None-Match': tag ?? '' } }),
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
  });

  it('answers 412 when If-Match names another version', async () => {
    const response = await app().fetch(
      request('PATCH', '/v1/agents/agt_1', {
        token: 'agents',
        headers: { 'If-Match': '"old"' },
        body: { name: 'New' },
      }),
    );
    expect(response.status).toBe(412);
    expect((await json(response)).code).toBe('precondition_failed');
  });

  it('accepts the current version, and a request without If-Match', async () => {
    const current = etagOf({ ...AGENT, id: 'agt_1' });
    const instance = app();
    const matching = await instance.fetch(
      request('PATCH', '/v1/agents/agt_1', {
        token: 'agents',
        headers: { 'If-Match': current },
        body: { name: 'New' },
      }),
    );
    expect(matching.status).toBe(200);
    const without = await instance.fetch(
      request('PATCH', '/v1/agents/agt_1', { token: 'agents', body: { name: 'New' } }),
    );
    expect(without.status).toBe(200);
  });
});

describe('paging and validation', () => {
  it('defaults the page size and passes the cursor through', async () => {
    const response = await app().fetch(request('GET', '/v1/agents?cursor=abc', { token: 'agents' }));
    const body = await json(response);
    expect((body.items as { name: string }[])[0]?.name).toBe('limit 50');
    expect(body.next_cursor).toBe('abc');
  });

  it('answers 422 invalid_input for a limit above the maximum, naming the field', async () => {
    const response = await app().fetch(request('GET', '/v1/agents?limit=201', { token: 'agents' }));
    expect(response.status).toBe(422);
    const body = await json(response);
    expect(body.code).toBe('invalid_input');
    expect((body.errors as { pointer: string }[]).map((error) => error.pointer)).toEqual(['/query/limit']);
  });

  it('round-trips a cursor and refuses a forged one', () => {
    const cursor = encodeCursor({ at: '2026-12-08T12:00:00Z', id: 'agt_1' });
    expect(decodeCursor(cursor)).toEqual({ at: '2026-12-08T12:00:00Z', id: 'agt_1' });
    try {
      decodeCursor('bm90LWpzb24');
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ApiProblem).toProblem().errors).toEqual([
        { pointer: '/query/cursor', detail: 'not a cursor this list wrote' },
      ]);
    }
  });

  it('carries the reason of a 422 not_callable (10.4 POST /v1/call-tasks)', () => {
    const thrown = new ApiProblem('not_callable', { reason: 'do_not_call' });
    expect(thrown.status).toBe(422);
    expect(thrown.toProblem('/v1/call-tasks')).toMatchObject({
      code: 'not_callable',
      status: 422,
      reason: 'do_not_call',
      instance: '/v1/call-tasks',
    });
    expect('reason' in new ApiProblem('conflict').toProblem()).toBe(false);
  });

  it('answers 413 for a body over the limit', async () => {
    const response = await app({ bodyLimitBytes: 10 }).fetch(
      request('POST', '/v1/agents', {
        token: 'agents',
        headers: { 'Idempotency-Key': 'k' },
        body: { name: 'A long name', languages: ['en'] },
      }),
    );
    expect(response.status).toBe(413);
    expect((await json(response)).code).toBe('payload_too_large');
  });
});

describe('composition', () => {
  it('refuses a router that redeclares a catalog route with its own object', () => {
    const router = createRouter();
    router.openapi({ ...org.getAgent, request: {} }, (c) => c.json(AGENT, 200));
    expect(() => testApp(CALLERS, { routers: [router] })).toThrow(/catalog's own route object/);
  });

  it('refuses two routers implementing the same route', () => {
    const one = createRouter();
    one.openapi(org.getAgent, (c) => c.json(AGENT, 200));
    const two = createRouter();
    two.openapi(org.getAgent, (c) => c.json(AGENT, 200));
    expect(() => testApp(CALLERS, { routers: [one, two] })).toThrow(/two routers/);
  });

  it('refuses a router route that was not built with defineRoute', () => {
    const router = createRouter();
    router.openapi(
      { method: 'get', path: '/v1/agents/{id}/extra', responses: { 200: jsonResponse(org.AgentSchema, 'x') } },
      (c) => c.json(AGENT, 200),
    );
    expect(() => testApp(CALLERS, { routers: [router] })).toThrow();
  });

  it('finds served routes the document does not declare', () => {
    const { app: instance, document } = testApp(CALLERS);
    instance.get('/v1/secret', (c) => c.text('x'));
    expect(undeclaredRoutes(instance.routes, document())).toEqual(['GET /v1/secret']);
  });

  it('lists the implemented routes', () => {
    const { implemented } = testApp(CALLERS, { routers: [agentRouter({ creates: 0 })] });
    expect(implemented.has('GET /v1/agents')).toBe(true);
    expect(implemented.has('GET /v1/me')).toBe(true);
  });

  it("writes an OpenAPI path in Hono's form, the inverse of catalogPath", () => {
    for (const path of ['/v1/me', '/v1/agents/{id}', '/hooks/openai/{routeToken}', '/v1/agents/{id}/x/{other_id}']) {
      expect(catalogPath(honoPath(path))).toBe(path);
    }
    expect(honoPath('/hooks/twilio/{routeToken}/{kind}')).toBe('/hooks/twilio/:routeToken/:kind');
    expect(honoPath('/a/{}/b')).toBe('/a/{}/b');
    expect(honoPath('/a/{b')).toBe('/a/{b');
    expect(honoPath('/a/{b{c}')).toBe('/a/:b{c');
  });

  it('converts a path in time linear in its length', () => {
    // A regular expression such as /\{([^}]+)\}/g takes quadratic time here, and this test would hang.
    const braces = '{'.repeat(200_000);
    expect(honoPath(braces)).toBe(braces);
    expect(honoPath(`${'{|'.repeat(100_000)}`)).toBe('{|'.repeat(100_000));
  });
});
