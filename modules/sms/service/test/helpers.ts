// The sms module under test: the test database, the contracts' fakes for the carriers, credentials,
// limits and consent (AGENTS.md rule 3), and the API kit with this package's router. Two
// organizations, each with a number on the operator's default Twilio account; a test may move a number
// to the organization's own Telnyx account. Every secret is made up at run time from short parts.
// Numbers are fictional (+1 NPA 555 01xx).

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type {
  CarrierEvent,
  Credential,
  KitCaller,
  OrgId,
  OrgTransaction,
  RawRequest,
  VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeCarrier,
  FakeConsentService,
  FakeCredentialResolver,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import {
  type AllTables,
  FakeNotifications,
  inModule,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { inModuleSend, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely, Transaction } from 'kysely';
import type { SmsDeps } from '../src/deps.ts';
import { routes } from '../src/routes.ts';
import { type SmsTrx, scoped } from '../src/scope.ts';
import { PostgresSmsService } from '../src/service.ts';

export const ORG_A = 'org_sms_a' as OrgId;
export const ORG_B = 'org_sms_b' as OrgId;
export const NUMBER_A = '+15145550131';
export const NUMBER_B = '+15145550132';
export const OTHER = '+15145550140';
export const ORIGIN = 'https://voice.example.test';
export const NUMBER_ID = (orgId: string) => `num_${orgId}`;

/** A clock a test moves by hand. */
export class ManualClock {
  #ms = Date.parse('2027-01-13T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);
  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

export interface SentJob {
  name: string;
  data: unknown;
  /** Whether the job was sent in a transaction, and in which module. */
  inTx: boolean;
}

export interface World {
  clock: ManualClock;
  credentials: FakeCredentialResolver;
  twilio: FakeCarrier;
  telnyx: FakeCarrier;
  lookup: FakeAdapterLookup;
  limits: FakeBillingLimits;
  consent: FakeConsentService;
  jobs: SentJob[];
  lines: Array<Record<string, unknown>>;
  deps: SmsDeps;
  sms: PostgresSmsService;
  services: Services;
  /** Credentials whose key can't be read: `byId` throws, as OwnCarrierUnavailableError does (Q247). */
  unreadable: Set<string>;
  /** A carrier webhook, as call setup passes it on once its signature is checked. */
  deliver(carrier: FakeCarrier, request: RawRequest): Promise<void>;
  /** A text to the number, from `from`, through the carrier and account that hold it. */
  receive(input: { to: string; from: string; body: string; carrier?: FakeCarrier }): Promise<void>;
}

export function world(
  database: Pick<TestDatabaseHandle, 'db'>,
  options: { consent?: boolean; publicOrigin?: string | null } = {},
): World {
  const clock = new ManualClock();
  const credentials = new FakeCredentialResolver({ now: clock.now });
  const twilio = new FakeCarrier({ carrier: 'twilio', credentials, now: clock.now });
  const telnyx = new FakeCarrier({ carrier: 'telnyx', credentials, now: clock.now });
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('carrier', ['twilio', 'telnyx'])],
    adapters: { carrier: { twilio: (bind) => twilio.bound(bind), telnyx: (bind) => telnyx.bound(bind) } },
    now: clock.now,
  });
  const limits = new FakeBillingLimits({ now: clock.now });
  limits.seedAccount(ORG_A, { state: 'free' });
  limits.seedAccount(ORG_B, { state: 'free' });
  const consent = new FakeConsentService({ now: clock.now });
  const jobs: SentJob[] = [];
  const { logger, lines } = memoryLogger();
  const unreadable = new Set<string>();
  const jobSender: Services['jobs'] = {
    send: inModuleSend(async (job, data, sendOptions) => {
      jobs.push({ name: job.name, data, inTx: sendOptions?.tx !== undefined });
      return null;
    }),
    retry: async () => false,
    cancel: async () => false,
    metrics: async () => [],
    list: async () => ({ items: [], next: null }),
    get: async () => null,
  };
  const origin = options.publicOrigin === undefined ? ORIGIN : (options.publicOrigin ?? undefined);
  const deps: SmsDeps = {
    db: database.db as Kysely<VoiceDatabase>,
    now: clock.now,
    logger: () => logger,
    adapters: () => lookup,
    credentials: () => ({
      byId: async (id, version) => {
        if (unreadable.has(id)) throw new Error('the key store is down');
        return credentials.byId(id, version);
      },
    }),
    limits: () => limits,
    consent: () => (options.consent === false ? null : consent),
    jobs: () => ({ send: jobSender.send }),
    publicOrigin: () => origin,
  };
  const sms = new PostgresSmsService(deps);
  const services: Services = {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: jobSender,
    now: clock.now,
    logger,
    domains: { credentials, limits, ...(options.consent === false ? {} : { consent }), sms },
  };
  const self: World = {
    clock,
    credentials,
    twilio,
    telnyx,
    lookup,
    limits,
    consent,
    jobs,
    lines,
    deps,
    sms,
    services,
    unreadable,
    async deliver(carrier, request) {
      const token = new URL(request.url).pathname.split('/')[3] ?? '';
      const hook = await carrier.verifyWebhook(request, token);
      if (hook === null) throw new Error('the fake carrier refused its own webhook');
      const { event } = await carrier.handleWebhook(hook);
      if (event === null || (event.type !== 'sms.received' && event.type !== 'sms.status')) {
        throw new Error(`not a text event: ${(event as CarrierEvent | null)?.type}`);
      }
      await sms.carrierEvent({ carrier: carrier.id, hook, event });
    },
    async receive(input) {
      const carrier = input.carrier ?? twilio;
      await self.deliver(
        carrier,
        await carrier.signedIncomingText({ to: input.to, from: input.from, body: input.body }),
      );
    },
  };
  return self;
}

/** The two organizations, each with a number on the operator's default Twilio account, held there. */
export async function seedOrgs(database: TestDatabaseHandle): Promise<void> {
  await database.seedOrg(ORG_A, { name: 'Clinique Alpha', timezone: 'America/Toronto', locale: 'en-CA' });
  await database.seedOrg(ORG_B, { name: 'Bravo Dental', timezone: 'America/Toronto', locale: 'en-CA' });
  for (const [orgId, e164] of [
    [ORG_A, NUMBER_A],
    [ORG_B, NUMBER_B],
  ] as const) {
    await asCore(database, orgId, (db) =>
      db
        .insertInto('core.phone_numbers')
        .values({
          id: NUMBER_ID(orgId),
          org_id: orgId,
          e164,
          capabilities: ['voice', 'sms'],
          carrier: 'twilio',
          carrier_number_id: `PN_${orgId}`,
          credential_id: 'env:twilio',
        })
        .execute(),
    );
  }
}

/** Holds both numbers at the operator's Twilio account, with their SMS URL, as buying them did. */
export async function holdNumbers(w: World): Promise<void> {
  for (const e164 of [NUMBER_A, NUMBER_B])
    await w.twilio.holdNumber(e164 as never, `${ORIGIN}/hooks/twilio/rt_env_twilio/sms`);
}

/** Moves the organization's number to its own Telnyx account, held there. Returns the credential. */
export async function moveToOwnTelnyx(
  database: TestDatabaseHandle,
  w: World,
  orgId: OrgId,
  e164: string,
): Promise<Credential> {
  const own = w.credentials.save({
    orgId,
    vendor: 'telnyx',
    apiKey: ['key', 'telnyx', orgId].join('-'),
    webhookSecret: ['wh', orgId].join('-'),
  });
  await w.telnyx.bound({ credential: own }).holdNumber(e164 as never, `${ORIGIN}/hooks/telnyx/${own.routeToken}/sms`);
  await asCore(database, orgId, (db) =>
    db
      .updateTable('core.phone_numbers')
      .set({ carrier: 'telnyx', credential_id: own.id })
      .where('id', '=', NUMBER_ID(orgId))
      .execute(),
  );
  return own;
}

/** Deletes every text, thread, STOP-list entry and event, and puts the numbers back on Twilio. */
export async function clearSms(database: TestDatabaseHandle): Promise<void> {
  await database.ready();
  await withPlatform(database.db, (tx) =>
    scoped(tx, async (trx) => {
      await trx.deleteFrom('sms.messages').execute();
      await trx.deleteFrom('sms.opt_outs').execute();
      await trx.deleteFrom('sms.threads').execute();
      await trx.deleteFrom('sms.outbox').execute();
      await trx.deleteFrom('sms.consumed_events').execute();
    }),
  );
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', async (trx) => {
      await trx
        .updateTable('core.phone_numbers')
        .set({ carrier: 'twilio', credential_id: 'env:twilio', released_at: null })
        .where('id', 'in', [NUMBER_ID(ORG_A), NUMBER_ID(ORG_B)])
        .execute();
      await trx
        .deleteFrom('core.phone_numbers')
        .where('id', 'not in', [NUMBER_ID(ORG_A), NUMBER_ID(ORG_B)])
        .execute();
      await trx.deleteFrom('core.contact_identities').where('org_id', 'in', [ORG_A, ORG_B]).execute();
      await trx
        .updateTable('core.contacts')
        .set({ merged_into_id: null })
        .where('org_id', 'in', [ORG_A, ORG_B])
        .execute();
      await trx.deleteFrom('core.contacts').where('org_id', 'in', [ORG_A, ORG_B]).execute();
    }),
  );
}

/** Runs `work` as the core module in the organization: a test's own core rows (numbers, contacts). */
export function asCore<T>(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  work: (trx: Transaction<AllTables>) => Promise<T>,
): Promise<T> {
  return withOrg(database.db, orgId, (tx) => inModule(tx, 'core', work));
}

/** Runs `work` in one transaction of the organization. */
export function inOrg<T>(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  work: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  return withOrg(database.db, orgId, work);
}

/** Runs `work` as the sms module, as the platform: a test's own reads. */
export function asSms<T>(database: Pick<TestDatabaseHandle, 'db'>, work: (trx: SmsTrx) => Promise<T>): Promise<T> {
  return withPlatform(database.db, (tx) => scoped(tx, work));
}

export function threads(database: Pick<TestDatabaseHandle, 'db'>) {
  return asSms(database, (trx) =>
    trx.selectFrom('sms.threads').selectAll().orderBy('created_at').orderBy('id').execute(),
  );
}

export function messages(database: Pick<TestDatabaseHandle, 'db'>) {
  return asSms(database, (trx) =>
    trx.selectFrom('sms.messages').selectAll().orderBy('created_at').orderBy('id').execute(),
  );
}

export function optOuts(database: Pick<TestDatabaseHandle, 'db'>) {
  return asSms(database, (trx) => trx.selectFrom('sms.opt_outs').selectAll().execute());
}

export interface OutboxRow {
  type: string;
  org_id: string | null;
  aggregate_id: string;
  // biome-ignore lint/suspicious/noExplicitAny: tests read the payloads field by field
  payload: any;
}

/** sms.outbox, oldest first; only `types` when given. */
export async function outbox(database: Pick<TestDatabaseHandle, 'db'>, ...types: string[]): Promise<OutboxRow[]> {
  const rows = await asSms(database, (trx) => {
    let query = trx.selectFrom('sms.outbox').select(['type', 'org_id', 'aggregate_id', 'payload']).orderBy('id');
    if (types.length > 0) query = query.where('type', 'in', types);
    return query.execute();
  });
  return rows as OutboxRow[];
}

/** A contact with a phone identity, as core keeps it. */
export async function addContact(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  id: string,
  phones: readonly string[],
  options: { primary?: boolean } = {},
): Promise<void> {
  await asCore(database, orgId, async (trx) => {
    await trx.insertInto('core.contacts').values({ id, org_id: orgId }).execute();
    for (const [n, phone] of phones.entries()) {
      await trx
        .insertInto('core.contact_identities')
        .values({
          id: `${id}_i${n}`,
          org_id: orgId,
          contact_id: id,
          kind: 'phone',
          value: phone,
          value_norm: phone,
          is_primary: options.primary ?? n === 0,
          source_module: 'core',
        })
        .execute();
    }
  });
}

const PERMISSIONS: VoicePermission[] = ['voice.calls.read', 'voice.calls.manage'];

/** The API with this package's router: a request as a member of `orgId`, with `permissions`. */
export function api(w: World) {
  const verifier: KitTokenVerifier = {
    verify: async (token): Promise<KitCaller> => {
      const [orgId, scope] = token.split(':');
      return {
        userId: `usr_${orgId}`,
        orgId: orgId as OrgId,
        permissions: scope === 'none' ? [] : PERMISSIONS,
        source: { kind: 'session', id: 'ses_1' },
        tokenId: 'tok_1',
        issuedAt: new Date(w.clock.now().getTime() - 60_000),
        expiresAt: new Date(w.clock.now().getTime() + 600_000),
      };
    },
  };
  const silent = createLogger({ write: () => {} });
  const { app } = createApiApp({ verifier, routers: [routes], logger: silent, now: w.clock.now, services: w.services });
  return async (token: string, path: string) => {
    const res = await app.request(
      new Request(`http://voice.test${path}`, { headers: token === '' ? {} : { authorization: `Bearer ${token}` } }),
    );
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
    return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as any };
  };
}
