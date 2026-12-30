// A harness for the email module's tests: the API kit with this package's router, the test database,
// the contracts' fakes for the mailer (SES) and object storage (R2, then S3), and a job recorder that
// runs `email.send` on demand (AGENTS.md rule 3).

import { createApiApp, domain, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { EmailQueued, EmailSendInput, KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeBlobStore,
  FakeFailover,
  FakeMailer,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import {
  emit,
  FakeNotifications,
  inModule,
  type ModuleTransaction,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { inModuleSend, sendNothing, type TestDatabaseHandle, untilRelayable } from '@devresponse/voice-db/testing';
import { type JobContext, relayOnce } from '@devresponse/voice-jobs';
import { consumers } from '../src/consumers.ts';
import { routes } from '../src/routes.ts';
import { type EmailRuntime, setEmailRuntime } from '../src/runtime.ts';
import { type EmailTrx, scoped } from '../src/scope.ts';
import { createEmailService, sendMail } from '../src/send.ts';

/** The API's JSON answers, which tests read field by field. */
// biome-ignore lint/suspicious/noExplicitAny: as the comment says
export type Json = any;

export const ORG_A = 'org_a' as OrgId;
export const ORG_B = 'org_b' as OrgId;
// Joined, so the secret scan sees no literal secret (as apps/server's connector test does).
export const SECRET = ['inbound', 'secret', 'for', 'tests', '0123456789abcdef'].join('-');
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

export interface SentJob {
  name: string;
  data: { orgId: string; messageId: string } & Record<string, unknown>;
  key: string | undefined;
  inTx: boolean;
}

export interface Harness {
  clock: ManualClock;
  mailer: FakeMailer;
  postmark: FakeMailer;
  r2: FakeBlobStore;
  s3: FakeBlobStore;
  jobs: SentJob[];
  /** The credits: every organization is on Free with 300. */
  limits: FakeBillingLimits;
  services: Services;
  request(
    method: string,
    path: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<Response>;
  /** A request as a member of `orgId` with every organization permission. */
  as(
    orgId: string,
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<{ status: number; body: Json; etag: string | null }>;
  /** A post to the inbound webhook, with the secret unless `authorization` is given. */
  inbound(routeToken: string, body: unknown, authorization?: string | null): Promise<{ status: number; body: Json }>;
  /** Runs every queued `email.send` job once, as attempt `attempt`. Answers their outcomes. */
  runSends(attempt?: number): Promise<string[]>;
  /** The relay over `modules`, with this package's consumers and these services. */
  relay(modules: readonly ('core' | 'inbox')[]): Promise<void>;
}

const PERMISSIONS: VoicePermission[] = [
  'voice.agents.manage',
  'voice.calls.read',
  'voice.calls.manage',
  'voice.credentials.manage',
];

let keys = 0;

export function harness(
  database: Pick<TestDatabaseHandle, 'db' | 'owner'>,
  runtime: Partial<EmailRuntime> = {},
): Harness {
  const clock = new ManualClock();
  const mailer = new FakeMailer({ id: 'ses' });
  const postmark = new FakeMailer({ id: 'postmark' });
  const r2 = new FakeBlobStore({ id: 'r2', now: clock.now });
  const s3 = new FakeBlobStore({ id: 's3', now: clock.now });
  const jobs: SentJob[] = [];
  const lookup = new FakeAdapterLookup({
    now: clock.now,
    bindings: [fakeBinding('email', ['ses', 'postmark']), fakeBinding('storage', ['r2', 's3'])],
    adapters: {
      email: { ses: () => mailer, postmark: () => postmark },
      storage: { r2: () => r2, s3: () => s3 },
    },
  });
  // On Pro: email is in the paid tiers only.
  const limits = new FakeBillingLimits({ now: clock.now, unseeded: { state: 'active' } });
  const services: Services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: {
      send: inModuleSend(async (job, data, options) => {
        jobs.push({
          name: job.name,
          data: data as SentJob['data'],
          key: options?.singletonKey,
          inTx: options?.tx !== undefined,
        });
        return `job_${jobs.length}`;
      }),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock.now,
    logger: silentLogger,
    domains: { failover: new FakeFailover({ lookup, now: clock.now }), limits },
  };
  services.domains.email = createEmailService(services);
  setEmailRuntime(services, {
    inboundSecret: SECRET,
    sendingDomains: ['mail.maple.test'],
    publicOrigin: 'https://voice.example.test',
    ...runtime,
  });
  const verifier: KitTokenVerifier = {
    verify: async (token): Promise<KitCaller> => {
      const [orgId, scope] = token.split(':');
      return {
        userId: `usr_${orgId}`,
        orgId: orgId as OrgId,
        permissions: scope === 'read' ? ['voice.calls.read'] : PERMISSIONS,
        source: { kind: 'session', id: 'ses_1' },
        tokenId: 'tok_1',
        issuedAt: new Date(clock.now().getTime() - 60_000),
        expiresAt: new Date(clock.now().getTime() + 600_000),
      };
    },
  };
  const { app: api } = createApiApp({ verifier, routers: [routes], logger: silentLogger, now: clock.now, services });
  const done = new Set<number>();

  const self: Harness = {
    clock,
    mailer,
    postmark,
    r2,
    s3,
    jobs,
    services,
    limits,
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
        }),
      );
    },
    async as(orgId, method, path, body, headers = {}) {
      keys += 1;
      const res = await self.request(method, path, {
        token: orgId,
        body,
        headers: { ...(method === 'POST' ? { 'idempotency-key': `email-key-${keys}` } : {}), ...headers },
      });
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text), etag: res.headers.get('etag') };
    },
    async inbound(routeToken, body, authorization = `Bearer ${SECRET}`) {
      const res = await api.request(
        new Request(`http://voice.test/hooks/email/${routeToken}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(authorization === null ? {} : { authorization }),
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      );
      const text = await res.text();
      return { status: res.status, body: text === '' ? null : JSON.parse(text) };
    },
    async runSends(attempt = 1) {
      const outcomes: string[] = [];
      for (const [i, job] of jobs.entries()) {
        if (job.name !== 'email.send' || done.has(i)) continue;
        try {
          outcomes.push(await sendMail(services, job.data, { lastAttempt: attempt > 6 }));
          done.add(i);
        } catch (error) {
          outcomes.push(`threw ${(error as Error).message}`);
        }
      }
      return outcomes;
    },
    async relay(modules) {
      const job: JobContext<unknown> = {
        id: 'job_relay',
        name: 'events.relay',
        data: {},
        orgId: null,
        attempt: 1,
        signal: new AbortController().signal,
        logger: silentLogger,
        db: database.db,
        send: sendNothing(),
        services,
      };
      await untilRelayable(database);
      const result = await relayOnce({ db: database.db, consumers, job, failures: new Map(), modules });
      if (result.held.length > 0) throw new Error(`relay held ${JSON.stringify(result.held)}`);
    },
  };
  return self;
}

/** Runs `work` as the email module, as the platform: a test's own reads and writes. */
export function asEmail<T>(database: Pick<TestDatabaseHandle, 'db'>, work: (trx: EmailTrx) => Promise<T>): Promise<T> {
  return withPlatform(database.db, (tx) => scoped(tx, work));
}

/** Runs `work` as the core module, as the platform. */
export function asCore<T>(
  database: Pick<TestDatabaseHandle, 'db'>,
  work: (trx: ModuleTransaction<'core'>) => Promise<T>,
): Promise<T> {
  return withPlatform(database.db, (tx) => inModule(tx, 'core', work));
}

/** Empties the email module and the outboxes these tests read; adds the two organizations. */
export async function reset(database: Pick<TestDatabaseHandle, 'db'>): Promise<void> {
  await asEmail(database, async (trx) => {
    await trx.deleteFrom('email.attachments').execute();
    await trx.deleteFrom('email.messages').execute();
    await trx.deleteFrom('email.threads').execute();
    await trx.deleteFrom('email.mailboxes').execute();
    await trx.deleteFrom('email.suppressions').execute();
    await trx.deleteFrom('email.outbox').execute();
  });
  await asCore(database, async (trx) => {
    for (const id of [ORG_A, ORG_B]) {
      await trx
        .insertInto('core.orgs')
        .values({ id, name: id === ORG_A ? 'Maple Dental' : 'Birch Law', timezone: 'America/Toronto', locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute();
    }
  });
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx.deleteFrom('calls.org_settings').where('org_id', 'in', [ORG_A, ORG_B]).execute(),
    ),
  );
}

/** Adds a contact with email addresses, as core does. */
export async function addContact(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  id: string,
  addresses: readonly string[],
): Promise<void> {
  await asCore(database, async (trx) => {
    await trx.insertInto('core.contacts').values({ id, org_id: orgId }).execute();
    for (const [n, value] of addresses.entries()) {
      await trx
        .insertInto('core.contact_identities')
        .values({
          id: `${id}_i${n}`,
          org_id: orgId,
          contact_id: id,
          kind: 'email',
          value,
          value_norm: value.trim().toLowerCase(),
          source_module: 'core',
        })
        .execute();
    }
  });
}

/** Publishes a core contact event as core does. */
export async function publishContact(
  database: Pick<TestDatabaseHandle, 'db'>,
  type: string,
  orgId: string,
  contactId: string,
  addresses: readonly string[],
  mergedInto?: string,
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', () =>
      emit(tx, {
        type,
        aggregateType: 'contact',
        aggregateId: contactId,
        aggregateVersion: 1,
        payload: {
          contact_id: contactId,
          identities: addresses.map((value) => ({ kind: 'email', value_norm: value.toLowerCase() })),
          ...(mergedInto === undefined ? {} : { merged_into_id: mergedInto }),
        },
      }),
    ),
  );
}

/** Publishes an inbox reply request as the inbox does. */
export async function requestReply(
  database: Pick<TestDatabaseHandle, 'db'>,
  orgId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'inbox', () =>
      emit(tx, {
        type: 'inbox.reply.requested.v1',
        aggregateType: 'inbox_reply',
        aggregateId: String(payload.reply_id),
        aggregateVersion: 1,
        payload,
      }),
    ),
  );
}

export interface OutboxRow {
  id: string;
  type: string;
  aggregate_id: string;
  org_id: string | null;
  payload: Record<string, unknown>;
}

/** email.outbox, oldest first; only `types` when given. */
export function outbox(database: Pick<TestDatabaseHandle, 'db'>, ...types: string[]): Promise<OutboxRow[]> {
  return asEmail(database, async (trx) => {
    let query = trx.selectFrom('email.outbox').selectAll().orderBy('id');
    if (types.length > 0) query = query.where('type', 'in', types);
    return (await query.execute()) as unknown as OutboxRow[];
  });
}

/** A mailbox through the API; answers its JSON. */
export async function mailbox(
  h: Harness,
  orgId: string,
  address: string,
  fields: Record<string, unknown> = {},
): Promise<Json> {
  const made = await h.as(orgId, 'POST', '/v1/email/mailboxes', { address, ...fields });
  if (made.status !== 201) throw new Error(`${made.status} ${JSON.stringify(made.body)}`);
  return made.body;
}

/** A mailbox's route token, read from its inbound URL. */
export function tokenOf(box: { inbound_url: string | null; route_token?: string }): string {
  if (box.route_token !== undefined) return box.route_token;
  const url = box.inbound_url ?? '';
  return url.slice(url.lastIndexOf('/') + 1);
}

/** Sends a mail as an organization, through EmailService. */
export function send(h: Harness, orgId: string, input: EmailSendInput): Promise<EmailQueued> {
  return withOrg(h.services.db, orgId, (tx) => domain(h.services, 'email').send(tx, input));
}
