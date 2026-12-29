// An API for tests: the API kit with this package's router, made-up callers by token, the test
// database, FakeBillingLimits as `limits`, and the fake kit registered as the kit client.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { useKitClient } from '../src/kit.ts';
import { createKitPlatformClient } from '../src/kit-client.ts';
import { routes } from '../src/routes.ts';
import { CLIENT_ID, CLIENT_SECRET, FakeKit, KIT_URL, type ManualClock, servicesFor, silentLogger } from './helpers.ts';

export const OPERATOR = 'org_devresponse';

export function caller(permissions: VoicePermission[], orgId: OrgId, now: Date): KitCaller {
  return {
    userId: orgId === OPERATOR ? 'usr_staff' : `usr_${orgId}`,
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  };
}

export interface TestApi {
  services: Services;
  kit: FakeKit;
  call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  ): Promise<{ status: number; body: any; etag: string | null; location: string | null }>;
}

let keys = 0;

export function testApi(
  database: TestDatabaseHandle,
  clock: ManualClock,
  callers: Record<string, KitCaller>,
  domains: Services['domains'],
  extra: Partial<Pick<Services, 'adapters' | 'jobs'>> = {},
): TestApi {
  const services: Services = { ...servicesFor(database, { now: clock.now, domains }), ...extra };
  const kit = new FakeKit();
  useKitClient(
    services,
    createKitPlatformClient({
      kitUrl: KIT_URL,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetch: kit.fetch,
      now: clock.now,
    }),
  );
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new Error('unknown test token');
      return found;
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger: silentLogger, now: clock.now, services });
  return {
    services,
    kit,
    async call(method, path, token, body, headers = {}) {
      keys += 1;
      const res = await app.request(
        new Request(`http://voice.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'POST' ? { 'idempotency-key': `api-key-${keys}` } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const text = await res.text();
      return {
        status: res.status,
        body: text === '' ? null : JSON.parse(text),
        etag: res.headers.get('etag'),
        location: res.headers.get('location'),
      };
    },
  };
}
