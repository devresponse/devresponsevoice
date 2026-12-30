// Test helpers: a clock moved by hand, an HTTP-level fake of the kit's token endpoint and its two
// lookups (contracts `spec/kit-token.json` `endpoints`), loggers, and a `Services` from the contracts'
// fakes and the test database. Every secret is made up at run time from short parts, so no literal
// here looks like one to the secret scan.

import type { Services } from '@devresponse/voice-api-kit';
import type { AdapterLookup, KitOrganizationStatus, OrgId } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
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

export const KIT_URL = 'https://kit.example.test';

/** A made-up value, built at run time. */
export function madeUp(name: string): string {
  return ['test', name, 'not', 'real'].join('-');
}

export const CLIENT_ID = madeUp('client-id');
export const CLIENT_SECRET = madeUp('client-secret');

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

  set(at: Date): void {
    this.#ms = at.getTime();
  }
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

export interface KitOrganizationAnswer {
  name?: string;
  status: KitOrganizationStatus;
  owners: string[];
  billing_managers: string[];
  call_readers: string[];
}

/** What the fake kit does for one organization: answer it, 404, fail with a status, hang, or answer garbage. */
export type KitOrgBehaviour = KitOrganizationAnswer | 'unknown' | { fail: number } | 'hang' | 'malformed';
export type KitUserBehaviour = { email: string; name: string | null } | null | 'failing';

/** What `PUT /api/v1/organizations/{id}/plan` takes. */
export interface KitPlan {
  version: number;
  plan: { key: string; version: number; name: string; features: string[] };
  endsAt: string | null;
}

/**
 * The kit's side over HTTP: `fetch` answers `/api/v1/auth/token` for the made-up client, and the two
 * lookups and the plan for a valid bearer token. Each request is counted.
 */
export class FakeKit {
  readonly organizations = new Map<string, KitOrgBehaviour>();
  readonly users = new Map<string, KitUserBehaviour>();
  /** The plan each organization holds; null for one that has none yet. One not here answers 404. */
  readonly plans = new Map<string, KitPlan | null | { fail: number } | 'malformed'>();
  down = false;
  requests = 0;
  tokenRequests = 0;
  /** The token's lifetime the kit answers, in seconds. */
  expiresIn = 900;
  readonly #tokens = new Set<string>();

  readonly fetch = async (input: string, init: RequestInit): Promise<Response> => {
    this.requests += 1;
    if (this.down) return new Response('down', { status: 503 });
    const url = new URL(input);
    if (url.origin !== KIT_URL) return new Response('wrong host', { status: 421 });
    if (url.pathname === '/api/v1/auth/token') return this.#token(init);
    const auth = new Headers(init.headers).get('authorization') ?? '';
    if (!this.#tokens.has(auth.replace(/^Bearer /, ''))) return json({ error: 'invalid_token' }, 401);
    const plan = /^\/api\/v1\/organizations\/([^/]+)\/plan$/.exec(url.pathname);
    if (plan !== null && init.method === 'PUT') return this.#plan(decodeURIComponent(plan[1] as string), init);
    const org = /^\/api\/v1\/organizations\/([^/]+)$/.exec(url.pathname);
    if (org !== null) return this.#organization(decodeURIComponent(org[1] as string), init);
    const user = /^\/api\/v1\/users\/([^/]+)$/.exec(url.pathname);
    if (user !== null) return this.#user(decodeURIComponent(user[1] as string));
    return json({ error: 'not_found' }, 404);
  };

  /** Forgets every token it gave, as a kit that rotated the client's secret does. */
  revokeTokens(): void {
    this.#tokens.clear();
  }

  #token(init: RequestInit): Response {
    this.tokenRequests += 1;
    const form = new URLSearchParams(String(init.body ?? ''));
    if (
      form.get('grant_type') !== 'client_credentials' ||
      form.get('client_id') !== CLIENT_ID ||
      form.get('client_secret') !== CLIENT_SECRET ||
      form.has('resource')
    ) {
      return json({ error: 'invalid_client' }, 401);
    }
    const token = ['kit', 'token', String(this.tokenRequests)].join('.');
    this.#tokens.add(token);
    return json({ access_token: token, token_type: 'Bearer', expires_in: this.expiresIn, scope: '' }, 200);
  }

  async #organization(id: string, init: RequestInit): Promise<Response> {
    const behaviour = this.organizations.get(id) ?? 'unknown';
    if (behaviour === 'unknown') return json({ error: 'not_found' }, 404);
    if (behaviour === 'malformed') return json({ organization: { id, status: 'gone' } }, 200);
    if (behaviour === 'hang') {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }
    if ('fail' in behaviour) return json({ error: 'failed' }, behaviour.fail);
    const list = (ids: string[]) => ids.map((user_id) => ({ user_id }));
    return json(
      {
        organization: {
          id,
          name: behaviour.name ?? `Organization ${id}`,
          status: behaviour.status,
          owners: list(behaviour.owners),
          billing_managers: list(behaviour.billing_managers),
          call_readers: list(behaviour.call_readers),
        },
      },
      200,
    );
  }

  #plan(id: string, init: RequestInit): Response {
    const held = this.plans.get(id);
    if (held === undefined) return json({ error: 'not_found' }, 404);
    if (held === 'malformed') return json({ result: 'applied' }, 200);
    if (held !== null && 'fail' in held) return json({ error: 'failed' }, held.fail);
    const sent = JSON.parse(String(init.body)) as KitPlan;
    if (held !== null && held.version >= sent.version) {
      return json({ result: 'unchanged', version: held.version, unknownFeatures: [] }, 200);
    }
    this.plans.set(id, sent);
    return json({ result: 'applied', version: sent.version, unknownFeatures: [] }, 200);
  }

  #user(id: string): Response {
    const behaviour = this.users.get(id) ?? null;
    if (behaviour === null) return json({ error: 'not_found' }, 404);
    if (behaviour === 'failing') return json({ error: 'failed' }, 503);
    return json({ user: { id, primary_email: behaviour.email, display_name: behaviour.name, extra: true } }, 200);
  }
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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
    domains: {
      // On Enterprise, with no limit, where a test isn't about the tier.
      limits: new FakeBillingLimits({
        ...(options.now === undefined ? {} : { now: options.now }),
        unseeded: { state: 'managed' },
      }),
      ...options.domains,
    },
  };
}

type Work<T> = (db: ModuleTransaction<ModuleName>) => Promise<T>;

/** Runs `work` as `module` in `orgId`'s transaction: a test's own seeds and reads. */
export function asOrg<T>(database: TestDatabaseHandle, orgId: string, module: ModuleName, work: Work<T>): Promise<T> {
  return withOrg(database.db, orgId, (tx) => inModule(tx, module, work));
}

/** Runs `work` as `module` in a platform transaction: a test's own seeds, reads and clean-ups. */
export function asPlatform<T>(database: TestDatabaseHandle, module: ModuleName, work: Work<T>): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, module, work));
}

/**
 * Stores a `core.uploads` row for an upload the fake upload service made, so an agent's greeting can
 * point at it (core.agents has a foreign key to core.uploads). The fake service keeps the upload itself.
 */
export async function storeUpload(
  database: TestDatabaseHandle,
  orgId: string,
  id: string,
  status: 'pending' | 'ready' | 'attached' = 'ready',
): Promise<void> {
  const checked = status === 'pending' ? null : { checked_type: 'wav', size_bytes: '4000', final_key: `final/${id}` };
  await asPlatform(database, 'core', (db) =>
    db
      .insertInto('core.uploads')
      .values({
        id,
        org_id: orgId,
        kind: 'greeting',
        file_name: 'greeting.wav',
        declared_type: 'audio/wav',
        declared_size_bytes: '4000',
        staging_key: `staging/${id}`,
        storage_id: 'test',
        status,
        expires_at: new Date('2027-01-01T00:00:00Z'),
        ...(checked ?? {}),
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

export type { OrgId };
