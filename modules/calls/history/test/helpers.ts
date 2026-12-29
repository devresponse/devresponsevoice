// Test helpers: a clock moved by hand, loggers, a `Services` from the contracts' fakes and the test
// database, an API over this package's router with made-up callers, and seeds for the calls module's
// rows (as the calls module) and the core rows they refer to (as core).

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { AdapterLookup, KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import {
  FakeNotifications,
  inModule,
  type ModuleName,
  type ModuleTransaction,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { inModuleSend, sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { routes } from '../src/routes.ts';

/** A clock a test moves by hand. */
export class ManualClock {
  #ms: number;
  readonly now = (): Date => new Date(this.#ms);

  constructor(start = '2026-12-09T09:00:00Z') {
    this.#ms = Date.parse(start);
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

/** A `Services` for a test (AGENTS.md "Services"): the test database and the contracts' fakes. */
export function servicesFor(
  database: TestDatabaseHandle,
  options: {
    now?: () => Date;
    logger?: Logger;
    adapters?: AdapterLookup;
    send?: JobSender;
    domains?: Services['domains'];
  } = {},
): Services {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: options.adapters ?? new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: inModuleSend(options.send ?? sendNothing()),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: options.now ?? (() => new Date('2026-12-09T09:00:00Z')),
    logger: options.logger ?? silentLogger,
    domains: options.domains ?? {},
  };
}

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
  call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  ): Promise<{ status: number; body: any; location: string | null }>;
}

let keys = 0;

/** The API kit with this package's router, made-up callers by token and the test database. */
export function testApi(
  database: TestDatabaseHandle,
  clock: ManualClock,
  callers: Record<string, KitCaller>,
  extra: Partial<Pick<Services, 'adapters' | 'jobs' | 'domains'>> = {},
): TestApi {
  const services: Services = { ...servicesFor(database, { now: clock.now }), ...extra };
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
    async call(method, path, token, body, headers = {}) {
      keys += 1;
      const res = await app.request(
        new Request(`http://voice.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(method === 'POST' ? { 'idempotency-key': `history-key-${keys}` } : {}),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text), location: res.headers.get('location') };
    },
  };
}

type Work<T> = (db: ModuleTransaction<ModuleName>) => Promise<T>;

/** Runs `work` as `module` in `orgId`'s transaction. */
export function asOrg<T>(database: TestDatabaseHandle, orgId: string, module: ModuleName, work: Work<T>): Promise<T> {
  return withOrg(database.db, orgId, (tx) => inModule(tx, module, work));
}

/** Runs `work` as `module` in a platform transaction: for a test's own reads across organizations. */
export function asPlatform<T>(database: TestDatabaseHandle, module: ModuleName, work: Work<T>): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, module, work));
}

/** An organization with one agent, `agt_<org>`. */
export async function seedOrgWithAgent(
  database: TestDatabaseHandle,
  orgId: string,
  options: { name?: string; timezone?: string } = {},
): Promise<string> {
  await database.seedOrg(orgId, {
    name: options.name ?? orgId,
    ...(options.timezone ? { timezone: options.timezone } : {}),
  });
  const agentId = `agt_${orgId}`;
  await asOrg(database, orgId, 'core', (db) =>
    db
      .insertInto('core.agents')
      .values({ id: agentId, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
      .execute(),
  );
  return agentId;
}

export interface CallSeed {
  id: string;
  orgId: string;
  startedAt: string;
  status?: string;
  outcome?: string | null;
  answeredAt?: Date | null;
  endedAt?: string | null;
  recordingKey?: string | null;
  summary?: string | null;
  archivedAt?: Date | null;
}

/** An ended inbound call of `agt_<org>` (as the calls module). */
export async function seedCall(database: TestDatabaseHandle, seed: CallSeed): Promise<void> {
  const started = new Date(seed.startedAt);
  await asOrg(database, seed.orgId, 'calls', (db) =>
    db
      .insertInto('calls.calls')
      .values({
        id: seed.id,
        org_id: seed.orgId,
        agent_id: `agt_${seed.orgId}`,
        direction: 'inbound',
        from_number: '+15145550122',
        to_number: '+15145550111',
        engine: 'gpt-live',
        carrier: 'twilio',
        status: seed.status ?? 'ended',
        outcome: seed.outcome === undefined ? 'answered' : seed.outcome,
        started_at: started,
        answered_at: seed.answeredAt === undefined ? started : seed.answeredAt,
        ended_at: seed.endedAt === undefined ? started : seed.endedAt === null ? null : new Date(seed.endedAt),
        billed_seconds: 60,
        recording_key: seed.recordingKey ?? null,
        summary: seed.summary === undefined ? 'Booked a cleaning.' : seed.summary,
        archived_at: seed.archivedAt ?? null,
      })
      .execute(),
  );
}
