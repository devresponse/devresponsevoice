// An API for tests: the API kit with this package's router and the test database.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications, inModule, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { routes } from '../src/routes.ts';
import { type QrRuntime, qrRuntime, setQrRuntime } from '../src/runtime.ts';
import { scoped } from '../src/scope.ts';

export const ORG_A = 'org_a';
export const ORG_B = 'org_b';
export const ORIGIN = 'https://voice.example.test';

export interface Harness {
  /** Set it to move the clock. */
  now: Date;
  permissions: VoicePermission[];
  /** What the log got. */
  log: string[];
  services: Services;
  as(
    orgId: string,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  ): Promise<{ status: number; body: any; etag: string }>;
  /** A code of `orgId` that opens https://www.example.com/menu, with `fields` instead. */
  // biome-ignore lint/suspicious/noExplicitAny: as above
  code(orgId?: string, fields?: Record<string, unknown>): Promise<any>;
  /** Opens a printed address, as a phone does, and has the scan written. */
  scan(url: string, init?: RequestInit): Promise<Response>;
}

let sent = 0;

export function harness(database: Pick<TestDatabaseHandle, 'db'>, runtime: Partial<QrRuntime> = {}): Harness {
  const log: string[] = [];
  const logger = createLogger({ write: (line) => log.push(line) });
  const clock = () => self.now;
  const services: Services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {}, now: clock }),
    jobs: {
      send: async () => null,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock,
    logger,
    domains: {},
  };
  setQrRuntime(services, { origin: ORIGIN, ...runtime });
  const verifier: KitTokenVerifier = {
    verify: async (token): Promise<KitCaller> => ({
      userId: `usr_${token}`,
      orgId: token as OrgId,
      permissions: self.permissions,
      source: { kind: 'session', id: 'ses_1' },
      tokenId: 'tok_1',
      issuedAt: new Date(self.now.getTime() - 60_000),
      expiresAt: new Date(self.now.getTime() + 600_000),
    }),
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: clock, services });
  const self: Harness = {
    now: new Date('2027-01-13T15:00:00Z'),
    permissions: ['voice.agents.manage'],
    log,
    services,
    async as(orgId, method, path, body, headers = {}) {
      sent += 1;
      const res = await app.request(`${ORIGIN}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${orgId}`,
          ...(method === 'POST' ? { 'idempotency-key': `qr-key-${sent}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text), etag: res.headers.get('etag') ?? '' };
    },
    async code(orgId = ORG_A, fields = {}) {
      const body = { name: 'Front door', target: 'url', target_url: 'https://www.example.com/menu', ...fields };
      const made = await self.as(orgId, 'POST', '/v1/qr/codes', body);
      if (made.status !== 201) throw new Error(JSON.stringify(made.body));
      return made.body;
    },
    async scan(url, init) {
      const answer = await app.request(url, init);
      await qrRuntime(services).scans.flush();
      return answer;
    },
  };
  return self;
}

/** No codes, and the two organizations, active. */
export async function clearCodes(database: Pick<TestDatabaseHandle, 'db'>): Promise<void> {
  await withPlatform(database.db, (tx) =>
    scoped(tx, async (trx) => {
      await trx.deleteFrom('qr.codes').execute();
      await trx.deleteFrom('qr.org_settings').execute();
      await trx.deleteFrom('qr.target_changes').execute();
    }),
  );
  for (const id of [ORG_A, ORG_B]) await setOrg(database, id, { kit_status: 'active', operator_suspended_at: null });
}

export async function setOrg(
  database: Pick<TestDatabaseHandle, 'db'>,
  id: string,
  change: { kit_status?: 'active' | 'suspended'; operator_suspended_at?: Date | null },
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.orgs')
        .values({ id, name: `Test ${id}`, timezone: 'America/Toronto', locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doUpdateSet(change))
        .execute(),
    ),
  );
}
