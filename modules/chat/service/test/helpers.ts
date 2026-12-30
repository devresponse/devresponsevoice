// An API for tests: the API kit with this package's router, the test database, and the contracts' fakes
// for knowledge and the chat model (AGENTS.md rule 3).

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  type ChatPublicMessage,
  type ChatSession,
  type ChatStreamEvent,
  ChatStreamEventSchema,
  type EventInput,
  type EventSink,
  type EventType,
  type KitCaller,
  type OrgId,
  type OrgTransaction,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeChatChannel,
  FakeChatModel,
  FakeEventSink,
  FakeFailover,
  FakeKeyWrapper,
  FakeKnowledgeService,
  FakeMailer,
  FakePeopleDirectory,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import {
  type AnyTransaction,
  type ChatOutboxTable,
  currentModule,
  FakeNotifications,
  inModule,
  type ModuleTransaction,
  withPlatform,
} from '@devresponse/voice-db';
import { assertInModule, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Selectable } from 'kysely';
import { routes } from '../src/routes.ts';
import { type ChatRuntime, setChatRuntime } from '../src/runtime.ts';
import { type ChatTrx, scoped } from '../src/scope.ts';
import type { ChatDb, ChatTables } from '../src/tables.ts';

export type Db = ChatDb;
export const OPERATOR = 'org_devresponse';
export const ORG_A = 'org_a' as OrgId;
export const ORG_B = 'org_b' as OrgId;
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

export interface Harness {
  clock: ManualClock;
  /** The one messaging app. */
  app: FakeChatChannel;
  model: FakeChatModel;
  knowledge: FakeKnowledgeService;
  /** The credits: every organization is on Free with 300. */
  limits: FakeBillingLimits;
  /** The public events (the event sink), each emitted inside the chat module. */
  events: ChatEventSink;
  people: FakePeopleDirectory;
  mailer: FakeMailer;
  /** The jobs sent, in order. */
  jobs: Array<{ name: string; data: unknown; startAfter: Date | undefined }>;
  services: Services;
  request(method: string, path: string, options?: RequestOptions): Promise<Response>;
  /** A request from a real server. */
  handle(request: Request): Promise<Response>;
  /** A webhook: a body as it is. */
  send(path: string, headers: Record<string, string>, body: string): Promise<Response>;
  /** A request as an organization's member (or staff, for the operator's organization) with every permission here. */
  as(
    orgId: string,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  ): Promise<{ status: number; body: any; etag: string | null }>;
  // biome-ignore lint/suspicious/noExplicitAny: as above
  widget(orgId?: string, fields?: Record<string, unknown>): Promise<any>;
  start(key: string, fields?: Record<string, unknown>): Promise<ChatSession>;
  /** Sends a message and reads the whole answer. */
  say(session: ChatSession, text: string, id?: string): Promise<ChatStreamEvent[]>;
  messages(session: ChatSession, after?: number): Promise<ChatPublicMessage[]>;
}

export interface RequestOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

const PERMISSIONS: VoicePermission[] = [
  'voice.agents.manage',
  'voice.calls.read',
  'voice.calls.manage',
  'voice.credentials.manage',
  'voice.ops.read',
  'voice.ops.manage',
  'voice.billing.manage',
];

let sent = 0;

export function harness(database: Pick<TestDatabaseHandle, 'db'>, runtime: Partial<ChatRuntime> = {}): Harness {
  const clock = new ManualClock();
  const app = new FakeChatChannel();
  const model = new FakeChatModel({ id: 'openai' });
  const knowledge = new FakeKnowledgeService({ now: clock.now, defaultTimeZone: 'America/Toronto' });
  const events = new ChatEventSink(clock.now);
  const people = new FakePeopleDirectory();
  const mailer = new FakeMailer({ id: 'ses' });
  const jobs: Harness['jobs'] = [];
  const lookup = new FakeAdapterLookup({
    bindings: [
      {
        dependency: 'email',
        order: ['ses'],
        levels: { ses: 'live' },
        mode: 'auto',
        active: 'ses',
        switchedAt: clock.now(),
        switchedBy: 'test',
        reason: null,
      },
      {
        dependency: 'llm.chat',
        order: ['openai'],
        levels: { openai: 'live' },
        mode: 'auto',
        active: 'openai',
        switchedAt: clock.now(),
        switchedBy: 'test',
        reason: null,
      },
    ],
    adapters: { email: { ses: () => mailer }, 'llm.chat': { openai: (bind) => model.bound(bind) } },
    now: clock.now,
  });
  const limits = new FakeBillingLimits({ now: clock.now });
  const services: Services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: {
      send: async (job, data, options) => {
        // As packages/jobs does (runner.ts `inTransaction`): a send in a transaction runs inside the
        // sending module's inModule, or the real runner refuses it and the transaction rolls back.
        assertInModule(options?.tx, `jobs.send(${job.name})`);
        const startAfter = options?.startAfter;
        jobs.push({ name: job.name, data, startAfter: startAfter instanceof Date ? startAfter : undefined });
        return null;
      },
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock.now,
    logger: silentLogger,
    domains: {
      keys: new FakeKeyWrapper(),
      knowledge,
      limits,
      events,
      people,
      failover: new FakeFailover({ lookup, now: clock.now }),
    },
  };
  setChatRuntime(services, { channels: { telegram: app }, publicOrigin: 'https://voice.example.test', ...runtime });
  const verifier: KitTokenVerifier = {
    verify: async (token): Promise<KitCaller> => ({
      userId: `usr_${token}`,
      orgId: token as OrgId,
      permissions: PERMISSIONS.filter((one) => token === OPERATOR || !/^voice\.(?:ops|billing)\./.test(one)),
      source: { kind: 'session', id: 'ses_1' },
      tokenId: 'tok_1',
      issuedAt: new Date(clock.now().getTime() - 60_000),
      expiresAt: new Date(clock.now().getTime() + 600_000),
    }),
  };
  const { app: api } = createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: clock.now,
    services,
  });

  const self: Harness = {
    clock,
    app,
    model,
    knowledge,
    limits,
    events,
    people,
    mailer,
    jobs,
    services,
    async request(method, path, options = {}) {
      return api.request(
        new Request(`http://voice.test${path}`, {
          method,
          headers: {
            ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
            ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...options.headers,
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
      );
    },
    async handle(request) {
      return api.fetch(request);
    },
    async send(path, headers, body) {
      return api.request(new Request(`http://voice.test${path}`, { method: 'POST', headers, body }));
    },
    async as(orgId, method, path, body, headers = {}) {
      sent += 1;
      const res = await self.request(method, path, {
        token: orgId,
        body,
        headers: { ...(method === 'POST' ? { 'idempotency-key': `chat-key-${sent}` } : {}), ...headers },
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text), etag: res.headers.get('etag') };
    },
    async widget(orgId = ORG_A, fields = {}) {
      const made = await self.as(orgId, 'POST', '/v1/chat/widgets', { name: 'Website', ...fields });
      if (made.status !== 201) throw new Error(JSON.stringify(made.body));
      return made.body;
    },
    async start(key, fields = {}) {
      const res = await self.request('POST', '/chat/v1/sessions', { body: { widget_key: key, ...fields } });
      if (res.status !== 201) throw new Error(await res.text());
      return (await res.json()) as ChatSession;
    },
    async say(session, text, id = `m_${sent++}`) {
      const res = await send(self, session, text, id);
      if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`);
      return eventsOf(await res.text());
    },
    async messages(session, after = 0) {
      const res = await self.request('GET', `/chat/v1/messages?after=${after}`, { token: session.session_token });
      return ((await res.json()) as { items: ChatPublicMessage[] }).items;
    },
  };
  return self;
}

export function send(
  h: Harness,
  session: ChatSession,
  text: string,
  id: string,
  options: RequestOptions = {},
): Promise<Response> {
  return h.request('POST', '/chat/v1/messages', {
    token: session.session_token,
    body: { ...runInput(session.conversation_id, text, id) },
    ...options,
  });
}

/** AG-UI's request, as its clients send it. */
export function runInput(threadId: string, text: string, id: string) {
  return {
    threadId,
    runId: `run_${id}`,
    state: {},
    messages: [{ id, role: 'user', content: text }],
    tools: [],
    context: [],
    forwardedProps: {},
  };
}

export function eventsOf(stream: string): ChatStreamEvent[] {
  return stream
    .split('\n\n')
    .filter((part) => part !== '')
    .map((part) => ChatStreamEventSchema.parse(JSON.parse(part.replace(/^data: /, ''))));
}

export function textOf(events: readonly ChatStreamEvent[]): string {
  return events.map((event) => (event.type === 'TEXT_MESSAGE_CONTENT' ? event.delta : '')).join('');
}

export function infoOf(events: readonly ChatStreamEvent[]) {
  return events.flatMap((event) => (event.type === 'CUSTOM' ? [event.value] : []))[0];
}

/** The event sink as the server wires it, which refuses an event emitted outside the chat module. */
export class ChatEventSink implements EventSink<OrgTransaction> {
  readonly #fake: FakeEventSink;

  constructor(now: () => Date) {
    this.#fake = new FakeEventSink({ now });
  }

  async emit(tx: OrgTransaction, event: EventInput) {
    if (currentModule(tx as AnyTransaction) !== 'chat')
      throw new Error(`${event.type} emitted outside the chat module`);
    return this.#fake.emit(tx, event as never);
  }

  ofType<T extends EventType>(type: T) {
    return this.#fake.ofType(type);
  }
}

/** Runs `work` as the chat module, as the platform: a test's own reads and writes. */
export function asChat<T>(database: Pick<TestDatabaseHandle, 'db'>, work: (trx: ChatTrx) => Promise<T>): Promise<T> {
  return withPlatform(database.db, (tx) => scoped(tx, work));
}

/** Runs `work` as the core module, as the platform: a test's own core rows (orgs, agents, contacts). */
export function asCore<T>(
  database: Pick<TestDatabaseHandle, 'db'>,
  work: (trx: ModuleTransaction<'core'>) => Promise<T>,
): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, 'core', work));
}

/** Every row of one of this package's tables, as the platform. */
export function rows<T extends keyof ChatTables>(database: TestDatabaseHandle, table: T) {
  return asChat(database, (trx) =>
    trx
      .selectFrom(table as 'chat.messages')
      .selectAll()
      .execute(),
  );
}

export type OutboxRow = Selectable<ChatOutboxTable> & { payload: Record<string, unknown> };

/** chat.outbox, oldest first; only `types` when given. */
export function outbox(database: TestDatabaseHandle, ...types: string[]): Promise<OutboxRow[]> {
  return withPlatform(database.db, (tx) =>
    inModule(tx, 'chat', async (trx) => {
      let query = trx.selectFrom('chat.outbox').selectAll().orderBy('id');
      if (types.length > 0) query = query.where('type', 'in', types);
      return (await query.execute()) as OutboxRow[];
    }),
  );
}

export async function clearChats(database: TestDatabaseHandle): Promise<void> {
  await asChat(database, async (db) => {
    await db.deleteFrom('chat.conversations').execute();
    await db.deleteFrom('chat.channels').execute();
    await db.deleteFrom('chat.widgets').execute();
    await db.deleteFrom('chat.usage').execute();
    await db.deleteFrom('chat.org_settings').execute();
    await db.deleteFrom('chat.platform_usage').execute();
    await db.updateTable('chat.platform_settings').set({ monthly_ai_replies: 300, daily_ai_replies: 2_000 }).execute();
  });
  await withPlatform(database.db, (tx) => inModule(tx, 'chat', (trx) => trx.deleteFrom('chat.outbox').execute()));
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', async (db) => {
      for (const id of [ORG_A, ORG_B, OPERATOR]) {
        const name = id === ORG_A ? 'Maple Dental' : `Test ${id}`;
        await db
          .insertInto('core.orgs')
          .values({ id, name, timezone: 'America/Toronto', locale: 'en-CA' })
          .onConflict((oc) => oc.column('id').doUpdateSet({ kit_status: 'active', operator_suspended_at: null }))
          .execute();
      }
    }),
  );
}

/** An identity of a contact, as core keeps it. */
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
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', async (trx) => {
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
    }),
  );
}

/** The contact a conversation names now. */
export async function linkedContact(database: Pick<TestDatabaseHandle, 'db'>, conversationId: string) {
  const row = await asChat(database, (trx) =>
    trx.selectFrom('chat.conversations').select('contact_id').where('id', '=', conversationId).executeTakeFirst(),
  );
  return row?.contact_id ?? null;
}
