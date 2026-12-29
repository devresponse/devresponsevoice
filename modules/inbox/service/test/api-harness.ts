// An API for tests: the API kit with this package's router and made-up callers by token.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { KitCaller, VoicePermission } from '@devresponse/voice-contracts';
import { routes } from '../src/routes.ts';
import { clock, silentLogger } from './helpers.ts';

export function caller(permissions: VoicePermission[], orgId: string, userId: string): KitCaller {
  const now = clock.now();
  return {
    userId,
    orgId,
    permissions,
    source: { kind: 'session', id: `ses_${userId}` },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  } as KitCaller;
}

export interface TestApi {
  call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  ): Promise<{ status: number; body: any; etag: string | null }>;
}

let keys = 0;

export function testApi(services: Services, callers: Record<string, KitCaller>): TestApi {
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new Error('unknown test token');
      return found;
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger: silentLogger, now: services.now, services });
  return {
    async call(method, path, token, body, headers = {}) {
      keys += 1;
      const res = await app.request(
        new Request(`http://voice.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'POST' ? { 'idempotency-key': `inbox-key-${keys}` } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text), etag: res.headers.get('etag') };
    },
  };
}
