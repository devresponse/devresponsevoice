// The routes a call reaches outside /v1 (10.1 webhooks, 10.3 tools): how they are declared, their own
// body limits, the call token on /mcp and /tools, and what /v1's middleware leaves alone on them.

import { type CallTokenClaims, Secret } from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { FakeNotifications, type VoiceDatabase } from '@devresponse/voice-db';
import { sendNothing } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createRoute, z } from '@hono/zod-openapi';
import type { Kysely } from 'kysely';
import { createRouter } from '../src/app.ts';
import type { AuditedRequest } from '../src/audit.ts';
import {
  CALL_TOKEN_SECURITY_SCHEME,
  callRouteKindForPath,
  callRouteMeta,
  callToken,
  DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES,
  defineCallRoute,
  RouteTokenParamSchema,
} from '../src/call-routes.ts';
import { createCallTokens } from '../src/call-token.ts';
import {
  CALL_ROUTE_CATALOG,
  ELEVENLABS_HOOK_BODY_LIMIT_BYTES,
  elevenLabsHook,
  mcpTools,
  openAiHook,
  runTool,
  twilioHook,
} from '../src/catalog/calls.ts';
import { services } from '../src/services.ts';
import { caller, memoryLogger, NOW, request, silentLogger, testApp } from './helpers.ts';

// Made at run time, so no secret-looking literal sits in the file (AGENTS.md "Secrets and data").
const SECRET = 't'.repeat(43);
const tokens = createCallTokens({ keys: [{ kid: 'k1', secret: new Secret(SECRET) }], now: () => NOW });
const IAT = Math.floor(NOW.getTime() / 1000);
const CLAIMS: CallTokenClaims = {
  iat: IAT,
  exp: IAT + 35 * 60,
  org: 'org_caller',
  agent: 'agent_1',
  call: 'call_1',
  direction: 'inbound',
  tools: ['getOrgHours'],
};
const CALLERS = { kit: caller(['voice.agents.manage']) };

const SERVICES = {
  db: {} as Kysely<VoiceDatabase>,
  adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
  jobs: {
    send: sendNothing(),
    retry: async () => false,
    cancel: async () => false,
    metrics: async () => [],
    list: async () => ({ items: [], next: null }),
    get: async () => null,
  },
  notifications: new FakeNotifications(),
  now: () => NOW,
  logger: silentLogger,
  domains: {},
};

/** A hook that answers what it received: the exact bytes, and the clock its services give. */
const echoHook = defineCallRoute(
  { kind: 'hook', bodyLimitBytes: 16 },
  {
    method: 'post',
    path: '/hooks/echo/{routeToken}',
    operationId: 'echoHook',
    summary: 'Echo',
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: { 200: { description: 'The body as received.' } },
  },
);

function hookRouter() {
  const router = createRouter();
  router.openapi(echoHook, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return new Response(bytes, {
      status: 200,
      headers: { 'x-route-token': c.req.valid('param').routeToken, 'x-now': services(c).now().toISOString() },
    });
  });
  router.openapi(twilioHook, async (c) => new Response(await c.req.text(), { status: 200 }));
  return router;
}

function toolRouter() {
  const router = createRouter();
  router.openapi(runTool, (c) => {
    const claims = callToken(c);
    return new Response(JSON.stringify({ name: c.req.valid('param').name, claims, org: c.get('orgId') }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return router;
}

function post(path: string, body: string | Uint8Array, headers: Record<string, string> = {}): Request {
  return new Request(`http://voice.test${path}`, { method: 'POST', headers, body });
}

describe('declaring a call route', () => {
  const base = {
    method: 'post',
    path: '/hooks/test/{routeToken}',
    request: { params: z.object({ routeToken: RouteTokenParamSchema }) },
    responses: { 200: { description: 'Handled.' } },
  } as const;

  it('refuses another method, a path outside its kind, a request body or a limit below one byte', () => {
    expect(() => defineCallRoute({ kind: 'hook' }, { ...base, method: 'get' })).toThrow('POST only');
    expect(() => defineCallRoute({ kind: 'tool' }, base)).toThrow('/mcp or /tools/');
    expect(() => defineCallRoute({ kind: 'hook' }, { ...base, path: '/v1/hooks/test' })).toThrow('/hooks/');
    expect(() =>
      defineCallRoute(
        { kind: 'hook' },
        {
          ...base,
          request: {
            ...base.request,
            body: { content: { 'application/json': { schema: z.object({ a: z.string() }) } } },
          },
        },
      ),
    ).toThrow('declare no request body');
    expect(() => defineCallRoute({ kind: 'hook', bodyLimitBytes: 0 }, base)).toThrow('bodyLimitBytes');
  });

  it('declares the auth and the answers each kind has, and keeps its meta', () => {
    /** What defineCallRoute adds beyond the config's own type. */
    const added = (route: object) => route as { security?: unknown; 'x-voice-auth'?: unknown };
    const hook = defineCallRoute({ kind: 'hook' }, base);
    expect(added(hook).security).toEqual([]);
    expect(added(hook)['x-voice-auth']).toEqual({ kind: 'vendor_signature' });
    expect(Object.keys(hook.responses).sort()).toEqual(['200', '401', '404', '413', '422', 'default']);
    expect(callRouteMeta(hook)).toEqual({
      kind: 'hook',
      method: 'POST',
      path: '/hooks/test/{routeToken}',
      bodyLimitBytes: DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES,
    });

    const tool = defineCallRoute(
      { kind: 'tool', bodyLimitBytes: 5 },
      { method: 'post', path: '/mcp', responses: { 200: { description: 'Answered.' } } },
    );
    expect(added(tool).security).toEqual([{ [CALL_TOKEN_SECURITY_SCHEME]: [] }]);
    expect(added(tool)['x-voice-auth']).toEqual({ kind: 'call_token' });
    expect(Object.keys(tool.responses).sort()).toEqual(['200', '401', '413', 'default']);
    expect(callRouteMeta(tool)?.bodyLimitBytes).toBe(5);
    expect(callRouteMeta(createRoute(base))).toBeUndefined();
  });

  it('tells the kind of a path', () => {
    expect(callRouteKindForPath('/hooks/openai/x')).toBe('hook');
    expect(callRouteKindForPath('/mcp')).toBe('tool');
    expect(callRouteKindForPath('/tools/getOrgHours')).toBe('tool');
    expect(callRouteKindForPath('/mcpx')).toBeNull();
    expect(callRouteKindForPath('/v1/hooks/x')).toBeNull();
  });

  it('catalogs every webhook and tool route of 10.1 and 10.3, each POST', () => {
    expect(CALL_ROUTE_CATALOG.map((route) => `${route.method.toUpperCase()} ${route.path}`).sort()).toEqual([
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
    expect(callRouteMeta(elevenLabsHook)?.bodyLimitBytes).toBe(ELEVENLABS_HOOK_BODY_LIMIT_BYTES);
    expect(callRouteMeta(openAiHook)?.bodyLimitBytes).toBe(DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES);
  });
});

describe('a webhook route (10.1)', () => {
  it('hands the handler the exact bytes and the services, with no kit token', async () => {
    const { app } = testApp(CALLERS, { routers: [hookRouter()], services: SERVICES });
    const body = ' {"a" : 1}\n';
    const answer = await app.fetch(post('/hooks/echo/rt_1', body, { 'content-type': 'application/json' }));
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(body);
    expect(answer.headers.get('x-route-token')).toBe('rt_1');
    expect(answer.headers.get('x-now')).toBe(NOW.toISOString());
    const form = 'Body=Hi+there&From=%2B15145550100';
    const twilio = await app.fetch(
      post('/hooks/twilio/rt_1/sms', form, { 'content-type': 'application/x-www-form-urlencoded' }),
    );
    expect(await twilio.text()).toBe(form);
  });

  it('answers 413 past its own limit, and takes a larger one where the route says so', async () => {
    const { app } = testApp(CALLERS, { routers: [hookRouter()], services: SERVICES });
    const over = await app.fetch(post('/hooks/echo/rt_1', 'x'.repeat(17)));
    expect(over.status).toBe(413);
    expect(over.headers.get('content-type')).toContain('application/problem+json');
    const big = new Uint8Array(DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES + 1);
    expect((await app.fetch(post('/hooks/openai/rt_1', big))).status).toBe(413);
    // ElevenLabs sends the call's audio in its post-call webhook (QUESTIONS.md Q15): 501 until built.
    expect((await app.fetch(post('/hooks/elevenlabs/rt_1/post-call', big))).status).toBe(501);
  });

  it('answers 501 until built, and 422 for a kind the route does not know', async () => {
    const { app } = testApp(CALLERS);
    const missing = await app.fetch(post('/hooks/openai/rt_1', '{}'));
    expect(missing.status).toBe(501);
    expect(((await missing.json()) as { code?: string }).code).toBe('not_implemented');
    expect((await app.fetch(post('/hooks/twilio/rt_1/fax', '{}'))).status).toBe(422);
    expect((await app.fetch(post('/hooks/openai/rt%201', '{}'))).status).toBe(422);
    expect((await app.fetch(post('/hooks/nobody/rt_1', '{}'))).status).toBe(404);
  });

  it("gets none of /v1's rate limit, idempotency keys, audit log or CORS", async () => {
    const audited: AuditedRequest[] = [];
    const { app } = testApp(CALLERS, {
      routers: [hookRouter()],
      services: SERVICES,
      rateLimit: { policy: { limit: 1, windowMs: 60_000 } },
      corsOrigins: ['https://app.example.test', 'https://www.shop.example.test'],
      audit: { record: (entry) => void audited.push(entry) },
    });
    for (let i = 0; i < 3; i += 1) {
      const answer = await app.fetch(post('/hooks/echo/rt_1', 'hi', { origin: 'https://app.example.test' }));
      expect(answer.status).toBe(200);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
      expect(answer.headers.get('ratelimit-policy')).toBeNull();
    }
    expect(audited).toEqual([]);
    // Each listed site may call /v1 from its pages, and no other.
    const allowed = async (origin: string) =>
      (
        await app.fetch(
          new Request('https://voice.test/v1/agents', {
            method: 'OPTIONS',
            headers: { origin, 'access-control-request-method': 'GET' },
          }),
        )
      ).headers.get('access-control-allow-origin');
    expect(await allowed('https://app.example.test')).toBe('https://app.example.test');
    expect(await allowed('https://www.shop.example.test')).toBe('https://www.shop.example.test');
    expect(await allowed('https://other.example.test')).toBeNull();
    // The browser asks first for each header the Voice UI's live updates send (GET /v1/events/stream).
    const preflight = await app.fetch(
      new Request('https://voice.test/v1/events/stream', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.example.test',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'authorization,cache-control,last-event-id',
        },
      }),
    );
    const headers = preflight.headers.get('access-control-allow-headers')?.split(',') ?? [];
    for (const name of ['authorization', 'cache-control', 'last-event-id']) expect(headers).toContain(name);
    // /v1 still has them: a POST without an Idempotency-Key is refused, and the next request is limited.
    const v1 = await app.fetch(request('POST', '/v1/agents', { token: 'kit', body: { name: 'x' } }));
    expect(v1.status).toBe(422);
    expect(((await v1.json()) as { errors?: unknown }).errors).toEqual([
      { pointer: '/headers/idempotency-key', detail: 'required' },
    ]);
    expect((await app.fetch(request('GET', '/v1/agents', { token: 'kit' }))).status).toBe(429);
  });
});

describe('a tool route (10.3, 6.3)', () => {
  it("runs with the call token's claims, and the token's organization as the request's", async () => {
    const { app } = testApp(CALLERS, { routers: [toolRouter()], callTokens: tokens, services: SERVICES });
    const token = await tokens.sign(CLAIMS);
    const answer = await app.fetch(post('/tools/getOrgHours', '{}', { authorization: `Bearer ${token}` }));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ name: 'getOrgHours', claims: CLAIMS, org: 'org_caller' });
  });

  it('answers 401 with WWW-Authenticate without a token, and with invalid_token for a bad one', async () => {
    const { logger, lines } = memoryLogger();
    const { app } = testApp(CALLERS, { routers: [toolRouter()], callTokens: tokens, logger });
    const none = await app.fetch(post('/tools/getOrgHours', '{}'));
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer realm="devresponse-voice-tools"');
    const forged = `${(await tokens.sign(CLAIMS)).slice(0, -3)}AAA`;
    for (const bearer of [forged, 'kit', 'not.a.token']) {
      const answer = await app.fetch(post('/mcp', '{}', { authorization: `Bearer ${bearer}` }));
      expect([bearer.slice(0, 12), answer.status]).toEqual([bearer.slice(0, 12), 401]);
      expect(answer.headers.get('www-authenticate')).toContain('error="invalid_token"');
    }
    const rejected = lines.filter((line) => line.msg === 'call token rejected');
    expect(rejected.map((line) => line.reason)).toEqual(['bad_signature', 'malformed', 'malformed']);
    expect(JSON.stringify(lines)).not.toContain(forged);
  });

  it('refuses an expired token, and serves nothing when the server has no call token keys', async () => {
    const later = createCallTokens({
      keys: [{ kid: 'k1', secret: new Secret(SECRET) }],
      now: () => new Date((CLAIMS.exp + 60) * 1000),
    });
    const token = await tokens.sign(CLAIMS);
    const expired = testApp(CALLERS, { routers: [toolRouter()], callTokens: later }).app;
    expect((await expired.fetch(post('/tools/getOrgHours', '{}', { authorization: `Bearer ${token}` }))).status).toBe(
      401,
    );
    const keyless = testApp(CALLERS, { routers: [toolRouter()] }).app;
    const answer = await keyless.fetch(post('/tools/getOrgHours', '{}', { authorization: `Bearer ${token}` }));
    expect(answer.status).toBe(503);
    expect((await keyless.fetch(post('/mcp', '{}', { authorization: `Bearer ${token}` }))).status).toBe(503);
  });

  it('checks the token before the body limit or a 501', async () => {
    const { app } = testApp(CALLERS, { callTokens: tokens });
    const big = new Uint8Array(DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES + 1);
    expect((await app.fetch(post('/mcp', big))).status).toBe(401);
    const token = await tokens.sign(CLAIMS);
    expect((await app.fetch(post('/mcp', big, { authorization: `Bearer ${token}` }))).status).toBe(413);
    expect((await app.fetch(post('/mcp', '{}', { authorization: `Bearer ${token}` }))).status).toBe(501);
    expect((await app.fetch(post('/tools/notATool', '{}', { authorization: `Bearer ${token}` }))).status).toBe(422);
  });
});

describe('composition', () => {
  it('refuses a router that implements a catalog call route with its own object', () => {
    const router = createRouter();
    const own = defineCallRoute(
      { kind: 'tool' },
      { method: 'post', path: '/mcp', operationId: 'mcpOwn', responses: { 200: { description: 'x' } } },
    );
    router.openapi(own, () => new Response(null, { status: 200 }));
    expect(() => testApp(CALLERS, { routers: [router] })).toThrow("catalog's own route object");
  });

  it('refuses a /hooks route that was not declared with defineCallRoute', () => {
    const router = createRouter();
    router.openapi(
      createRoute({ method: 'post', path: '/hooks/plain', responses: { 200: { description: 'x' } } }),
      () => new Response(null, { status: 200 }),
    );
    expect(() => testApp(CALLERS, { routers: [router] })).toThrow('defineCallRoute');
  });

  it('puts every call route in the document with its auth, and the call token scheme', () => {
    const { document } = testApp(CALLERS, { routers: [hookRouter(), toolRouter()] });
    const doc = document();
    const paths = (doc.paths ?? {}) as Record<string, Record<string, Record<string, unknown>> | undefined>;
    const op = (path: string) => paths[path]?.post;
    expect(op('/hooks/echo/{routeToken}')?.security).toEqual([]);
    expect(op('/mcp')?.security).toEqual([{ callToken: [] }]);
    expect(op('/tools/{name}')?.['x-voice-auth']).toEqual({ kind: 'call_token' });
    expect(doc.components?.securitySchemes?.[CALL_TOKEN_SECURITY_SCHEME]).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(mcpTools.path).toBe('/mcp');
  });
});
