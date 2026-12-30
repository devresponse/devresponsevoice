// Test helpers: events published as their modules publish them (inside the module, into its outbox),
// the relay with the inbox's consumers, and reads of the inbox's tables. Each test file has its own
// database (useTestDatabase).

import type { Services } from '@devresponse/voice-api-kit';
import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import {
  emit,
  FakeNotifications,
  inModule,
  type ModuleName,
  type ModuleTransaction,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { inModuleSend, sendNothing, type TestDatabaseHandle, untilRelayable } from '@devresponse/voice-db/testing';
import { type ConsumerDefinition, type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { expect } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { consumers as inboxConsumers } from '../src/consumers.ts';

export const ORG_A = 'org_a';
export const ORG_B = 'org_b';
export const silentLogger = createLogger({ write: () => {} });

export class ManualClock {
  #ms = Date.parse('2027-01-13T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);
  set(at: string): void {
    this.#ms = Date.parse(at);
  }
  advance(ms: number): void {
    this.#ms += ms;
  }
}

export const clock = new ManualClock();

/** The server's `Services` for a test. */
export function servicesFor(database: Pick<TestDatabaseHandle, 'db'>, sent: unknown[] = []): Services {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: inModuleSend(async (job: unknown, data: unknown) => {
        sent.push({ job, data });
        return null;
      }),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock.now,
    logger: silentLogger,
    // On Pro: answers by text and email are in the paid tiers only.
    domains: { limits: new FakeBillingLimits({ now: clock.now, unseeded: { state: 'active' } }) },
  } as unknown as Services;
}

export function jobContext(database: Pick<TestDatabaseHandle, 'db'>, data: unknown = {}): JobContext<unknown> {
  return {
    id: 'job_1',
    name: 'events.relay',
    data,
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: silentLogger,
    db: database.db,
    send: sendNothing(),
    services: servicesFor(database),
  };
}

export interface Published {
  type: string;
  aggregateType?: string;
  aggregateId: string;
  version?: number;
  payload: Record<string, unknown>;
}

/** Writes an event into `module`'s outbox, as that module does, in the organization's transaction. */
export async function publish(
  database: Pick<TestDatabaseHandle, 'db'>,
  module: ModuleName,
  orgId: string,
  event: Published,
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, module, () =>
      emit(tx, {
        type: event.type,
        aggregateType: event.aggregateType ?? event.type.split('.')[1] ?? 'thing',
        aggregateId: event.aggregateId,
        aggregateVersion: event.version ?? 1,
        payload: event.payload,
      }),
    ),
  );
}

/** One relay pass with the inbox's consumers (or others), which must hold nothing. */
export async function relay(
  database: Pick<TestDatabaseHandle, 'db' | 'owner'>,
  options: { consumers?: readonly ConsumerDefinition[]; modules?: readonly ModuleName[] } = {},
): Promise<number> {
  await untilRelayable(database);
  const result = await relayOnce({
    db: database.db,
    consumers: options.consumers ?? inboxConsumers,
    job: jobContext(database),
    failures: new Map(),
    ...(options.modules === undefined ? {} : { modules: options.modules }),
  });
  expect(result.held).toEqual([]);
  return result.applied;
}

/** Publishes, then relays. */
export async function deliver(
  database: Pick<TestDatabaseHandle, 'db' | 'owner'>,
  module: ModuleName,
  orgId: string,
  ...events: Published[]
): Promise<void> {
  for (const event of events) await publish(database, module, orgId, event);
  await relay(database);
}

export function asModule<T>(
  database: Pick<TestDatabaseHandle, 'db'>,
  module: ModuleName,
  work: (trx: ModuleTransaction<ModuleName>) => Promise<T>,
): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, module, work));
}

/** An organization's conversations, oldest first, as the organization sees them. */
export function conversations(database: Pick<TestDatabaseHandle, 'db'>, orgId: string = ORG_A) {
  return withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'inbox', (trx) =>
      trx.selectFrom('inbox.conversations').selectAll().orderBy('created_at').orderBy('id').execute(),
    ),
  );
}

/** An organization's items, oldest first. */
export function items(database: Pick<TestDatabaseHandle, 'db'>, orgId: string = ORG_A) {
  return withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'inbox', (trx) =>
      trx.selectFrom('inbox.items').selectAll().orderBy('occurred_at').orderBy('id').execute(),
    ),
  );
}

export function threads(database: Pick<TestDatabaseHandle, 'db'>, orgId: string = ORG_A) {
  return withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'inbox', (trx) =>
      trx.selectFrom('inbox.source_threads').selectAll().orderBy('source_thread_id').execute(),
    ),
  );
}

/** The inbox's outbox, oldest first; only `type` when given. */
export function inboxOutbox(database: Pick<TestDatabaseHandle, 'db'>, type?: string) {
  return asModule(database, 'inbox', async (trx) => {
    let query = trx.selectFrom('inbox.outbox').selectAll().orderBy('id');
    if (type !== undefined) query = query.where('type', '=', type);
    return (await query.execute()) as Array<{ type: string; org_id: string | null; payload: Record<string, unknown> }>;
  });
}

/** Removes every row the tests write, so each test starts from an empty inbox. */
export async function clearAll(database: Pick<TestDatabaseHandle, 'db'>): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'inbox', async (trx) => {
      for (const table of [
        'inbox.conversation_labels',
        'inbox.read_state',
        'inbox.items',
        'inbox.source_threads',
        'inbox.conversations',
        'inbox.labels',
        'inbox.saved_views',
        'inbox.outbox',
      ] as const) {
        await trx.deleteFrom(table).execute();
      }
    });
  });
}

export interface TestIdentity {
  kind: 'phone' | 'email' | 'telegram' | 'whatsapp' | 'chat_visitor';
  value: string;
}

/** Adds a contact with its identities, as the core module does. */
export async function addContact(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  id: string,
  identities: readonly TestIdentity[],
): Promise<void> {
  await asModule(database, 'core', async (trx) => {
    await trx.insertInto('core.contacts').values({ id, org_id: orgId }).execute();
    for (const [n, identity] of identities.entries()) {
      await trx
        .insertInto('core.contact_identities')
        .values({
          id: `${id}_i${n}`,
          org_id: orgId,
          contact_id: id,
          kind: identity.kind,
          value: identity.value,
          value_norm: identity.kind === 'email' ? identity.value.trim().toLowerCase() : identity.value,
          source_module: 'core',
        })
        .execute();
    }
  });
}

/** The payload of a core contact event. */
export function contactEvent(
  type: 'created' | 'updated' | 'merged' | 'deleted',
  contactId: string,
  identities: readonly TestIdentity[],
  mergedInto?: string,
): Published {
  return {
    type: `core.contact.${type}.v1`,
    aggregateType: 'contact',
    aggregateId: contactId,
    payload: {
      contact_id: contactId,
      identities: identities.map((one) => ({
        kind: one.kind,
        value_norm: one.kind === 'email' ? one.value.toLowerCase() : one.value,
      })),
      ...(mergedInto === undefined ? {} : { merged_into_id: mergedInto }),
    },
  };
}

/** An agent, which calls need. */
export async function addAgent(database: Pick<TestDatabaseHandle, 'db'>, orgId: string, id: string): Promise<void> {
  await asModule(database, 'core', (trx) =>
    trx.insertInto('core.agents').values({ id, org_id: orgId, name: 'Front desk' }).execute(),
  );
}

let made = 0;
const nextId = (prefix: string) => {
  made += 1;
  return `${prefix}_${made}`;
};

export async function addCall(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  fields: {
    id?: string;
    agentId: string;
    from?: string;
    to?: string;
    direction?: 'inbound' | 'outbound';
    contactId?: string | null;
    summary?: string | null;
    createdAt?: Date;
  },
): Promise<string> {
  const id = fields.id ?? nextId('call');
  await asModule(database, 'calls', (trx) =>
    trx
      .insertInto('calls.calls')
      .values({
        id,
        org_id: orgId,
        agent_id: fields.agentId,
        direction: 'inbound',
        from_number: fields.from ?? '+14165550100',
        to_number: fields.to ?? '+14165550999',
        engine: 'test',
        status: 'ended',
        outcome: 'completed',
        billed_seconds: 125,
        contact_id: fields.contactId ?? null,
        summary: fields.summary ?? null,
        created_at: fields.createdAt ?? clock.now(),
      })
      .execute(),
  );
  return id;
}

export async function addCallback(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  fields: { id?: string; callId?: string | null; from?: string; body?: string; urgent?: boolean; createdAt?: Date },
): Promise<string> {
  const id = fields.id ?? nextId('msg');
  await asModule(database, 'calls', (trx) =>
    trx
      .insertInto('calls.callback_requests')
      .values({
        id,
        org_id: orgId,
        call_id: fields.callId ?? null,
        from_number: fields.from ?? '+14165550100',
        callback_number: fields.from ?? '+14165550100',
        name: 'Ana',
        body: fields.body ?? 'Please call me back about the order.',
        urgent: fields.urgent ?? false,
        created_at: fields.createdAt ?? clock.now(),
      })
      .execute(),
  );
  return id;
}

export async function addVoicemail(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  fields: { id?: string; callId?: string | null; from?: string; transcript?: string | null; createdAt?: Date },
): Promise<string> {
  const id = fields.id ?? nextId('vm');
  const at = fields.createdAt ?? clock.now();
  await asModule(database, 'calls', (trx) =>
    trx
      .insertInto('calls.voicemails')
      .values({
        id,
        org_id: orgId,
        call_id: fields.callId ?? null,
        source: 'safety_net',
        from_number: fields.from ?? '+14165550100',
        duration_seconds: 20,
        transcript: fields.transcript ?? 'Hi, it is Ana, call me back.',
        received_at: at,
        imported_at: at,
        created_at: at,
      })
      .execute(),
  );
  return id;
}

/** An sms message event (channels brief shape). */
export function smsMessage(fields: {
  type?: 'received' | 'queued' | 'updated' | 'deleted';
  id: string;
  thread: string;
  direction?: 'incoming' | 'outgoing';
  from?: string;
  to?: string;
  text?: string;
  at: Date;
  version?: number;
  status?: string;
  contactId?: string | null;
  replyId?: string;
}): Published {
  const incoming = (fields.direction ?? 'incoming') === 'incoming';
  return {
    type: `sms.message.${fields.type ?? (incoming ? 'received' : 'queued')}.v1`,
    aggregateType: 'sms_message',
    aggregateId: fields.id,
    version: fields.version ?? 1,
    payload: {
      message_id: fields.id,
      thread_id: fields.thread,
      ...(fields.contactId === undefined ? {} : { contact_id: fields.contactId }),
      direction: fields.direction ?? 'incoming',
      from: fields.from ?? (incoming ? '+14165550100' : '+14165550999'),
      to: fields.to ?? (incoming ? '+14165550999' : '+14165550100'),
      preview: fields.text ?? 'Hello there',
      status: fields.status ?? (incoming ? 'received' : 'queued'),
      ...(fields.replyId === undefined ? {} : { reply_id: fields.replyId }),
      occurred_at: fields.at.toISOString(),
      version: fields.version ?? 1,
    },
  };
}

/** An email message event (channels brief shape). */
export function emailMessage(fields: {
  type?: 'received' | 'queued' | 'updated' | 'deleted';
  id: string;
  thread: string;
  direction?: 'incoming' | 'outgoing';
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  at: Date;
  version?: number;
  contactId?: string | null;
}): Published {
  const incoming = (fields.direction ?? 'incoming') === 'incoming';
  const other = incoming ? (fields.from ?? 'ana@example.test') : (fields.to ?? 'ana@example.test');
  return {
    type: `email.message.${fields.type ?? (incoming ? 'received' : 'queued')}.v1`,
    aggregateType: 'email_message',
    aggregateId: fields.id,
    version: fields.version ?? 1,
    payload: {
      message_id: fields.id,
      thread_id: fields.thread,
      ...(fields.contactId === undefined ? {} : { contact_id: fields.contactId }),
      direction: fields.direction ?? 'incoming',
      identities: [{ kind: 'email', value_norm: other.toLowerCase() }],
      from: incoming ? other : 'desk@business.test',
      from_name: incoming ? 'Ana' : null,
      to: incoming ? 'desk@business.test' : other,
      subject: fields.subject ?? 'Order 42',
      preview: fields.text ?? 'Where is my order?',
      has_attachments: false,
      status: incoming ? 'received' : 'queued',
      occurred_at: fields.at.toISOString(),
      version: fields.version ?? 1,
    },
  };
}

/** A chat message event (chat module's events.ts shape). */
export function chatMessage(fields: {
  type?: 'created' | 'updated';
  id: string;
  conversation: string;
  sender?: 'visitor' | 'agent' | 'staff';
  text?: string;
  at: Date;
  version?: number;
  channel?: string;
  contactId?: string | null;
  identities?: TestIdentity[];
}): Published {
  return {
    type: `chat.chat_message.${fields.type ?? 'created'}.v1`,
    aggregateType: 'chat_message',
    aggregateId: fields.id,
    version: fields.version ?? 1,
    payload: {
      message_id: fields.id,
      conversation_id: fields.conversation,
      channel: fields.channel ?? 'web',
      sender: fields.sender ?? 'visitor',
      text_preview: fields.text ?? 'Are you open on Sunday?',
      contact_id: fields.contactId ?? null,
      identities: (fields.identities ?? []).map((one) => ({ kind: one.kind, value_norm: one.value })),
      delivery: fields.sender === 'visitor' || fields.sender === undefined ? null : 'sent',
      occurred_at: fields.at.toISOString(),
      version: fields.version ?? 1,
    },
  };
}

export const minutes = (n: number, from: Date = clock.now()) => new Date(from.getTime() + n * 60_000);
