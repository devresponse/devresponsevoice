// An API for tests: the API kit with this package's router, made-up callers by token, the test
// database, and the fakes of the other domains as `Services.domains`.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { FakeNotifications, type VoiceDatabase } from '@devresponse/voice-db';
import { inModuleSend, sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { routes } from '../src/routes.ts';
import { type Harness, silentLogger } from './helpers.ts';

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

/** The server's `Services` for a test: the harness's fakes and this package's messages. */
export function servicesFor(
  database: TestDatabaseHandle,
  h: Harness,
  options: { send?: JobSender; domains?: Services['domains'] } = {},
): Services {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: inModuleSend(options.send ?? sendNothing()),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: h.clock.now,
    logger: silentLogger,
    domains: {
      // On Pro: contacts are in the paid tiers only.
      limits: new FakeBillingLimits({ now: h.clock.now, unseeded: { state: 'active' } }),
      contacts: h.contacts as unknown as NonNullable<Services['domains']['contacts']>,
      tasks: h.tasks,
      events: h.events,
      messages: h.messages,
      ...options.domains,
    },
  };
}

export interface TestApi {
  services: Services;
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
    services,
    async call(method, path, token, body, headers = {}) {
      keys += 1;
      const res = await app.request(
        new Request(`http://voice.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'POST' ? { 'idempotency-key': `appointments-key-${keys}` } : {}),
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
