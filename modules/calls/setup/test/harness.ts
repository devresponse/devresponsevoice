// A call setup under test: the API kit with this package's router, the test database, and the
// contracts' fakes for every vendor and other domain (AGENTS.md rule 3). Two organizations, each with
// an agent and a number, on the operator's default credentials. Every secret is made up at run time
// from short parts, so no literal here looks like one to the secret scan. Numbers are fictional
// (+1 NPA 555 01xx).

import {
  createApiApp,
  createCallTokens,
  type KitTokenVerifier,
  parseCallTokenKeys,
  type Services,
} from '@devresponse/voice-api-kit';
import type {
  CallHandoff,
  CodeCallEvent,
  CodeMessageService,
  OrgId,
  OrgOpeningHours,
  OrgTransaction,
  WebhookResponse,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeBlobStore,
  FakeCallHandoff,
  FakeCarrier,
  FakeConsentService,
  FakeContactService,
  FakeCredentialResolver,
  FakeDialerProgress,
  FakeEventSink,
  FakeHealthRecorder,
  FakeKnowledgeService,
  FakeOutboundRoute,
  FakeSmsService,
  FakeTaskService,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import {
  type AllTables,
  currentModule,
  FakeNotifications,
  inModule,
  isOpenTransaction,
  type ModuleName,
  type ModuleTransaction,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';
import { routes } from '../src/routes.ts';
import { usePublicOrigin } from '../src/webhook.ts';

export const ORG_A = 'org_setup_a';
export const ORG_B = 'org_setup_b';
export const AGENT_A = 'agt_setup_a';
export const AGENT_B = 'agt_setup_b';
export const NUMBER_A = '+15145550101';
export const NUMBER_B = '+15145550102';
export const CALLER = '+15145550120';
export const EDGE = 'https://edge.example.test';
export const OUT_B_ROUTE = 'B-tw-oa';

type Db = Kysely<unknown> | Kysely<AllTables>;
type Work<T> = (db: ModuleTransaction<ModuleName>) => Promise<T>;

/** Runs `work` as `module` in one transaction of the organization: a test's own reads and writes. */
export function asOrg<T>(db: Db, orgId: OrgId, work: Work<T>, module: ModuleName = 'calls'): Promise<T> {
  return withOrg(db, orgId, (tx) => inModule(tx, module, work));
}

/** As asOrg, as the calls module. */
export function asCalls<T>(db: Db, orgId: OrgId, work: Work<T>): Promise<T> {
  return asOrg(db, orgId, work, 'calls');
}

/** As asOrg, as the core module (agents, numbers, contacts). */
export function asCore<T>(db: Db, orgId: OrgId, work: Work<T>): Promise<T> {
  return asOrg(db, orgId, work, 'core');
}

/** Runs `work` as `module`'s platform role in one platform transaction. */
export function asPlatform<T>(db: Db, work: Work<T>, module: ModuleName = 'calls'): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, module, work));
}

/** Deletes every call and outbound task, for a fresh test. */
export async function clearCalls(database: TestDatabaseHandle): Promise<void> {
  await database.ready();
  await asPlatform(database.db, async (db) => {
    await db.deleteFrom('calls.calls').execute();
    await db.deleteFrom('calls.tasks').execute();
  });
}

/** The outbound task a test call belongs to (calls.calls.task_id), for the contact `contactId`. */
export async function ensureTask(
  database: TestDatabaseHandle,
  orgId: OrgId,
  taskId: string,
  contactId = `con_task_${orgId}`,
): Promise<void> {
  await asCore(database.db, orgId, (db) =>
    db
      .insertInto('core.contacts')
      .values({ id: contactId, org_id: orgId, display_name: 'Jamie' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
  await asCalls(database.db, orgId, (db) =>
    db
      .insertInto('calls.tasks')
      .values({
        id: taskId,
        org_id: orgId,
        contact_id: contactId,
        phone: CALLER,
        purpose: 'callback',
        goal: 'Call back about the message left this morning.',
        not_before: new Date('2026-12-01T00:00:00Z'),
        status: 'in_progress',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/**
 * FakeEventSink that also checks what the real sink needs (modules/webhooks/service/src/sink.ts): an
 * event is emitted inside the calls module's inModule, so it lands in calls.outbox.
 */
export class CallsEventSink extends FakeEventSink {
  override emit: FakeEventSink['emit'] = (tx, event) => {
    if (isOpenTransaction(tx) && currentModule(tx as never) !== 'calls') {
      return Promise.reject(new TypeError(`${event.type} emitted outside inModule(tx, 'calls')`));
    }
    return super.emit(tx, event);
  };
}

/** A clock a test moves by hand. */
export class ManualClock {
  #ms: number;
  readonly now = (): Date => new Date(this.#ms);

  constructor(start = '2026-12-09T15:00:00Z') {
    this.#ms = Date.parse(start);
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

/**
 * The runners' side of the hand-over: FakeCallHandoff, told about a call once the call row is in the
 * caller's transaction, as W1-RUN finds it there; another organization's call stays unknown.
 */
export class DatabaseHandoff implements CallHandoff {
  readonly fake = new FakeCallHandoff();

  async handOff(tx: OrgTransaction, callId: string): Promise<void> {
    await this.#learn(tx, callId);
    return this.fake.handOff(tx, callId);
  }

  async deliverEvents(tx: OrgTransaction, callId: string, events: Parameters<CallHandoff['deliverEvents']>[2]) {
    await this.#learn(tx, callId);
    return this.fake.deliverEvents(tx, callId, events);
  }

  async #learn(tx: OrgTransaction, callId: string): Promise<void> {
    const row = await inModule(tx, 'calls', (db) =>
      db.selectFrom('calls.calls').select('id').where('id', '=', callId).executeTakeFirst(),
    );
    if (row !== undefined) this.fake.addCall(tx.orgId, callId);
  }
}

/** Monday to Friday, 09:00 to 17:00 in Toronto. */
export const WEEKDAY_HOURS: OrgOpeningHours = {
  timeZone: 'America/Toronto',
  weekly: (['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, opens: '09:00', closes: '17:00' })),
  closures: [],
};

/** The code messages (modules/calls/messages), as call setup uses them: what it passed on, and the answer. */
export class CodeMessagesStub implements CodeMessageService {
  readonly events: Array<{ carrier: string; code: string | undefined; event: CodeCallEvent }> = [];
  answer: WebhookResponse | null = null;

  async deliver(): Promise<void> {}
  async textStatus(): Promise<void> {}
  async textReceived(): Promise<void> {}

  async carrierEvent(input: Parameters<CodeMessageService['carrierEvent']>[0]): Promise<WebhookResponse | null> {
    this.events.push({ carrier: input.carrier, code: input.hook.query.code, event: input.event });
    return this.answer;
  }
}

export interface Setup {
  services: Services;
  clock: ManualClock;
  engine: FakeVoiceEngine;
  /** An engine that takes its plan in the webhook's response and sends call events by webhook. */
  ultravox: FakeVoiceEngine;
  credentials: FakeCredentialResolver;
  health: FakeHealthRecorder;
  limits: FakeBillingLimits;
  contacts: FakeContactService;
  knowledge: FakeKnowledgeService;
  tasks: FakeTaskService;
  events: CallsEventSink;
  handoff: DatabaseHandoff;
  storage: FakeBlobStore;
  /** The operator's carrier (`twilio`), bound as the lookup binds it. */
  carrier: FakeCarrier;
  dialer: FakeDialerProgress;
  consent: FakeConsentService;
  /** The sms module, which call setup passes the carriers' text webhooks to. */
  sms: FakeSmsService;
  /** The code messages, which call setup passes a code call's key and status to. */
  codes: CodeMessagesStub;
  lookup: FakeAdapterLookup;
  lines: Array<Record<string, unknown>>;
  /** Sends a signed webhook to the app, as the vendor would. */
  send(request: {
    url: string;
    method: string;
    headers: Readonly<Record<string, string>>;
    body: Uint8Array;
  }): Promise<Response>;
}

/** A made-up call token key, at run time. */
function madeUpKeys(): string {
  return ['k1:', 'test', 'call', 'token', 'key', 'not', 'real', 'x'.repeat(24)].join('');
}

export function newSetup(
  database: TestDatabaseHandle,
  options: { omit?: Array<keyof Services['domains']> } = {},
): Setup {
  const clock = new ManualClock();
  const credentials = new FakeCredentialResolver({ now: clock.now });
  const engine = new FakeVoiceEngine({ engine: 'gpt-live', credentials, now: clock.now });
  const ultravox = new FakeVoiceEngine({ engine: 'ultravox', credentials, now: clock.now });
  const storage = new FakeBlobStore({ id: 'r2' });
  const carrier = new FakeCarrier({ carrier: 'twilio', credentials, now: clock.now });
  const lookup = new FakeAdapterLookup({
    bindings: [
      fakeBinding('voice.inbound', ['gpt-live', 'ultravox']),
      fakeBinding('voice.outbound', ['gpt-live']),
      fakeBinding('storage', ['r2']),
      fakeBinding('outbound.routes', [OUT_B_ROUTE]),
      fakeBinding('carrier', ['twilio']),
    ],
    adapters: {
      'voice.inbound': { 'gpt-live': (bind) => engine.bound(bind), ultravox: (bind) => ultravox.bound(bind) },
      'voice.outbound': { 'gpt-live': (bind) => engine.bound(bind) },
      storage: { r2: () => storage },
      carrier: { twilio: (bind) => carrier.bound(bind) },
      'outbound.routes': { [OUT_B_ROUTE]: () => new FakeOutboundRoute({ method: 'carrier-dials' }) },
    },
    now: clock.now,
  });
  const health = new FakeHealthRecorder({ lookup, now: clock.now });
  const limits = new FakeBillingLimits({ now: clock.now });
  limits.seedAccount(ORG_A, { state: 'free' });
  limits.seedAccount(ORG_B, { state: 'free' });
  const contacts = new FakeContactService({ now: clock.now });
  const knowledge = new FakeKnowledgeService({ now: clock.now });
  knowledge.setHours(ORG_A, WEEKDAY_HOURS);
  knowledge.setHours(ORG_B, WEEKDAY_HOURS);
  const tasks = new FakeTaskService({ callbackDelaySeconds: 0, now: clock.now });
  const events = new CallsEventSink({ now: clock.now });
  const handoff = new DatabaseHandoff();
  const dialer = new FakeDialerProgress();
  const consent = new FakeConsentService({ now: clock.now });
  const sms = new FakeSmsService();
  const codes = new CodeMessagesStub();
  const callTokens = createCallTokens({ keys: parseCallTokenKeys(madeUpKeys()), now: clock.now });
  const domains: Services['domains'] = {
    credentials,
    health,
    limits,
    contacts,
    knowledge,
    tasks,
    events,
    handoff,
    callTokens,
    dialer,
    consent,
    sms,
    codeMessages: codes,
  };
  for (const key of options.omit ?? []) delete domains[key];
  const { logger, lines } = memoryLogger();
  const services: Services = {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock.now,
    logger,
    domains,
  };
  usePublicOrigin(services, EDGE);
  const verifier: KitTokenVerifier = {
    verify: async () => {
      throw new Error('no kit tokens on webhooks');
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: clock.now, services });
  return {
    services,
    clock,
    engine,
    ultravox,
    credentials,
    health,
    limits,
    contacts,
    knowledge,
    tasks,
    events,
    handoff,
    storage,
    carrier,
    dialer,
    consent,
    sms,
    codes,
    lookup,
    lines,
    send: async (request) =>
      app.request(
        new Request(request.url, {
          method: request.method,
          headers: { ...request.headers },
          body: request.body.slice().buffer as ArrayBuffer,
        }),
      ),
  };
}

/** The two organizations, each with an agent and a number on the operator's default Twilio account. */
export async function seedOrgs(database: TestDatabaseHandle): Promise<void> {
  await database.seedOrg(ORG_A, { name: 'Clinique Alpha', timezone: 'America/Toronto', locale: 'en-CA' });
  await database.seedOrg(ORG_B, { name: 'Bravo Dental', timezone: 'America/Toronto', locale: 'en-CA' });
  for (const [orgId, agentId, e164] of [
    [ORG_A, AGENT_A, NUMBER_A],
    [ORG_B, AGENT_B, NUMBER_B],
  ] as const) {
    await asCore(database.db, orgId, async (db) => {
      await db
        .insertInto('core.agents')
        .values({
          id: agentId,
          org_id: orgId,
          name: 'Desk',
          languages: ['en-CA'],
          voices: JSON.stringify({ 'gpt-live': 'marin' }),
          greeting: 'Thanks for calling.',
        })
        .execute();
      await db
        .insertInto('core.phone_numbers')
        .values({
          id: `num_${orgId}`,
          org_id: orgId,
          e164,
          carrier: 'twilio',
          carrier_number_id: `PN_${orgId}`,
          credential_id: 'env:twilio',
          agent_id: agentId,
        })
        .execute();
    });
  }
}

/** The caller as a contact, in the fake service and in the table that a call's `contact_id` points at. */
export async function seedCaller(
  database: TestDatabaseHandle,
  setup: { contacts: FakeContactService },
  orgId: OrgId,
  options: { blocked?: boolean } = {},
): Promise<void> {
  const id = `con_${orgId}`;
  const blockedAt = options.blocked === true ? new Date('2026-12-01T00:00:00Z') : null;
  setup.contacts.seedContact(orgId, { id, phone: CALLER, name: 'Sam', blockedAt });
  await asCore(database.db, orgId, async (db) => {
    await db
      .insertInto('core.contacts')
      .values({ id, org_id: orgId, display_name: 'Sam', blocked_at: blockedAt })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    await db
      .insertInto('core.contact_identities')
      .values({
        id: `ci_${id}`,
        org_id: orgId,
        contact_id: id,
        kind: 'phone',
        value: CALLER,
        value_norm: CALLER,
        is_primary: true,
        source_module: 'core',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  });
}

/** The call rows of an organization, oldest first. */
export async function callsOf(database: TestDatabaseHandle, orgId: OrgId) {
  return asCalls(database.db, orgId, (db) =>
    db.selectFrom('calls.calls').selectAll().orderBy('created_at').orderBy('id').execute(),
  );
}
