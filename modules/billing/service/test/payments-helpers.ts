// A shop for the payment tests: the billing routes and jobs over the test database, with the contracts'
// fake payment provider behind them. Its messages go through the real webhook route, and the jobs that
// the routes and the sweeps send are run as the job runner runs them.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type {
  BillingProvider,
  BillingProviderId,
  KitCaller,
  OrgId,
  SubscriptionRecord,
  VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingProvider,
  type FakeBillingProviderOptions,
  FakeFailover,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import type { BillingProviderDriver } from '@devresponse/voice-contracts/suites';
import type { Logger } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { JobDefinition } from '@devresponse/voice-jobs';
import {
  emailNoticeJob,
  emailNoticesJob,
  nightlyCheckJob,
  paymentJob,
  paymentsJob,
  paymentsStuckJob,
  planDueJob,
  plansDueJob,
  promoAttemptsJob,
  rollCycleJob,
  rollCyclesJob,
  sendPlanJob,
  sendPlansJob,
  topUpJob,
  topUpsJob,
} from '../src/jobs.ts';
import { paymentDeps, useReturnPages } from '../src/payments/deps.ts';
import { routes } from '../src/routes.ts';
import { type BillingTransaction, scoped } from '../src/tables.ts';
import { type Harness, harness, memoryLogger, servicesFor } from './helpers.ts';

export type Json = Record<string, unknown>;

export const UI = 'https://voice.example.com';
export const OUR_SITE = 'https://www.example.org';
export const NOW = '2026-12-09T15:00:00.000Z';
export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** The business that buys, another one, and DevResponse's own organization. */
export const ORG = 'org_pay_a';
export const OTHER = 'org_pay_b';
export const OPERATOR = 'org_devresponse';

export const STARTER = 'starter-month-cad@1';
export const PRO = 'pro-month-cad@1';
export const STARTER_YEAR = 'starter-year-cad@1';
export const PRO_YEAR = 'pro-year-cad@1';
export const PACK = 'pack-1000-cad@1';

const JOBS: readonly JobDefinition[] = [
  nightlyCheckJob,
  sendPlanJob,
  sendPlansJob,
  paymentJob,
  paymentsJob,
  paymentsStuckJob,
  planDueJob,
  plansDueJob,
  promoAttemptsJob,
  rollCycleJob,
  rollCyclesJob,
  topUpJob,
  topUpsJob,
  emailNoticeJob,
  emailNoticesJob,
];

export interface Answer {
  status: number;
  body: Json;
}

/** What the tests make happen at a provider: every part of the contract suite's driver. */
export type ProviderDriver = Required<BillingProviderDriver>;
export type CreateProvider = (now: () => Date) => { provider: BillingProvider; driver: ProviderDriver };

export function fakeProvider(options: FakeBillingProviderOptions): ReturnType<CreateProvider> {
  const provider = new FakeBillingProvider(options);
  return { provider, driver: provider };
}

export class Shop {
  readonly h: Harness;
  readonly provider: BillingProvider;
  /** What happens at the provider: its customers, their cards and its clock. */
  readonly driver: ProviderDriver;
  readonly services: Services;
  readonly logs: Array<Record<string, unknown>>;
  /** The provider this shop sells through only once the tests switch to it, if it has one. */
  readonly other: ReturnType<CreateProvider> | null;
  readonly #lookup: FakeAdapterLookup;
  readonly #database: TestDatabaseHandle;
  readonly #logger: Logger;
  readonly #callers = new Map<string, KitCaller>();
  readonly #app: ReturnType<typeof createApiApp>['app'];
  #sent: Array<{ name: string; data: unknown }> = [];
  #keys = 0;

  constructor(
    database: TestDatabaseHandle,
    create: CreateProvider = (now) => fakeProvider({ now }),
    createOther?: CreateProvider,
  ) {
    this.#database = database;
    this.h = harness();
    this.h.clock.set(NOW);
    const { logger, lines } = memoryLogger();
    this.#logger = logger;
    this.logs = lines;
    const { now } = this.h.clock;
    const made = create(now);
    this.provider = made.provider;
    this.driver = made.driver;
    const other = createOther?.(now) ?? null;
    this.other = other;
    /** The provider whose keys aren't set. */
    const shut = (id: BillingProviderId) => new FakeBillingProvider({ id, mode: null, now });
    const lookup = new FakeAdapterLookup({
      bindings: [
        fakeBinding('payments', ['stripe', 'authorizenet'], { active: this.provider.id }),
        fakeBinding('email', ['fake']),
      ],
      adapters: {
        payments: {
          stripe: () => shut('stripe'),
          authorizenet: () => shut('authorizenet'),
          ...(other === null ? {} : { [other.provider.id]: () => other.provider }),
          [this.provider.id]: () => this.provider,
        },
        email: { fake: () => this.h.mailer },
      },
      now,
    });
    this.#lookup = lookup;
    this.services = servicesFor(database, this.h, {
      adapters: lookup,
      logger,
      send: (async (job: { name: string }, data: unknown) => {
        this.#sent.push({ name: job.name, data });
        return 'job_1';
      }) as never,
    });
    this.services.domains = { ...this.services.domains, failover: new FakeFailover({ lookup, now }) };
    useReturnPages(this.services, { uiOrigin: UI, origins: [OUR_SITE] });
    const verifier: KitTokenVerifier = {
      verify: async (token) => {
        const found = this.#callers.get(token);
        if (found === undefined) throw new Error('unknown test token');
        return found;
      },
    };
    this.#app = createApiApp({
      verifier,
      routers: [routes],
      logger,
      now,
      services: this.services,
      rateLimit: { policy: { limit: 10_000, windowMs: 60_000 } },
    }).app;
  }

  get deps() {
    return paymentDeps(this.services, this.#logger);
  }

  /** Somebody who may sign in, and whether they get the organization's receipts. */
  person(userId: string, orgId: OrgId, permissions: VoicePermission[] = ['voice.billing.manage']): void {
    this.#callers.set(userId, {
      userId,
      orgId,
      permissions,
      source: { kind: 'api_key', id: `key_${userId}` },
      tokenId: `tok_${userId}`,
      issuedAt: new Date(0),
      expiresAt: new Date('2100-01-01T00:00:00Z'),
    });
  }

  /** The people of the tests: an owner and a reader of ORG, the owner of OTHER, and two operators. */
  staff(): void {
    this.person('owner', ORG);
    this.person('reader', ORG, ['voice.billing.read']);
    this.person('other', OTHER);
    const operates: VoicePermission[] = ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'];
    this.person('operator', OPERATOR, operates);
    this.h.people.setPeople(ORG, 'billing_managers', [
      { userId: 'somebody', email: 'first@example.com', name: null },
      { userId: 'owner', email: 'owner@example.com', name: 'Olive Owner' },
    ]);
    this.h.people.setPeople(OTHER, 'billing_managers', [{ userId: 'other', email: 'other@example.com', name: null }]);
  }

  put(path: string, token: string, etag: string, body: unknown): Promise<Answer> {
    return this.call('PUT', path, token, body, { 'if-match': etag });
  }

  async call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Answer> {
    this.#keys += 1;
    const response = await this.#app.request(
      new Request(`http://voice.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(method === 'GET' ? {} : { 'idempotency-key': `pay-${this.#keys}` }),
          ...headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Json) };
  }

  hook(request: Request): Promise<Response> {
    return Promise.resolve(this.#app.request(request));
  }

  /** Runs a job as the runner does, and then what it and the routes sent, until nothing is left. */
  async run(...jobs: JobDefinition[]): Promise<void> {
    for (const job of jobs) this.#sent.push({ name: job.name, data: {} });
    for (let next = this.#sent.shift(); next !== undefined; next = this.#sent.shift()) {
      const { name, data } = next;
      const definition = JOBS.find((job) => job.name === name);
      if (definition === undefined) throw new Error(`no job ${name} in this test`);
      await definition.run({
        id: 'job_1',
        name,
        data,
        orgId: null,
        attempt: 1,
        signal: new AbortController().signal,
        logger: this.#logger,
        db: this.#database.db,
        send: async (job: { name: string }, work: unknown) => {
          this.#sent.push({ name: job.name, data: work });
          return 'sent';
        },
        services: this.services,
      } as never);
    }
  }

  /** New purchases go to the other provider from now on, as an operator switches them. */
  sellAt(provider: BillingProvider | undefined): void {
    if (provider === undefined) throw new Error('this shop has one provider');
    this.#lookup.switchTo('payments', provider.id, { by: 'operator', reason: 'A test.' });
    // Longer than a copy of the binding is kept.
    this.h.clock.advance(10_000);
  }

  /** Forgets the jobs that were sent, as a queue that lost them would. */
  loseJobs(): void {
    this.#sent = [];
  }

  /** The provider sends what happened, in this order and as often as `times` says. */
  async deliver(options: { reverse?: boolean; times?: number } = {}): Promise<number> {
    const requests = [...(await this.driver.takeWebhooks()), ...((await this.other?.driver.takeWebhooks()) ?? [])];
    if (options.reverse === true) requests.reverse();
    for (const request of requests) {
      for (let time = 0; time < (options.times ?? 1); time += 1) {
        const answer = await this.hook(request.clone() as Request);
        if (answer.status !== 200) throw new Error(`the webhook answered ${answer.status}`);
        await this.run();
      }
    }
    return requests.length;
  }

  /** The minute's and the ten minutes' sweeps, and the months that ended. */
  sweep(): Promise<void> {
    return this.run(rollCyclesJob, paymentsJob, plansDueJob, topUpsJob);
  }

  /** This many credits are left, all of them the plan's of this month. */
  leaveCredits(credits: number) {
    return this.read(ORG, async (db) => {
      await db.updateTable('billing.credit_lots').set({ remaining: 0 }).execute();
      const plan = await db
        .selectFrom('billing.credit_lots')
        .select('id')
        .where('kind', '=', 'plan')
        .orderBy('starts_at', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      await db
        .updateTable('billing.credit_lots')
        .set({ remaining: credits * 1_000 })
        .where('id', '=', plan.id)
        .execute();
    });
  }

  /** The subjects of the emails sent so far. */
  async mails(): Promise<string[]> {
    await this.run(emailNoticesJob);
    return this.h.mailer.sent.map((mail) => mail.subject);
  }

  /** What a member sees of the plan: the state, the tier, and the credits left of each kind. */
  async seen(token = 'owner'): Promise<unknown[]> {
    const { state, plan, credits } = (await this.call('GET', '/v1/billing/account', token)).body;
    const kinds = (credits as { by_kind: Array<{ kind: string; left: number }> }).by_kind;
    return [state, (plan as Json).key, ...kinds.map(({ kind, left }) => `${kind} ${left}`)];
  }

  checkoutId(orderId: unknown): Promise<string> {
    return this.asPlatform(async (db) => {
      const row = await db
        .selectFrom('billing.orders')
        .select('checkout_id')
        .where('id', '=', String(orderId))
        .executeTakeFirstOrThrow();
      return row.checkout_id ?? '';
    });
  }

  /** Buys the item and pays for it on the page, and the provider's messages arrive. Answers the order. */
  async bought(item: string, token = 'owner'): Promise<Json> {
    const answer = await this.call('POST', '/v1/billing/checkout', token, { item });
    if (answer.status !== 200) throw new Error(`the checkout answered ${answer.status}: ${answer.body.detail}`);
    const order = answer.body.order as Json;
    await this.driver.pay(await this.checkoutId(order.id));
    await this.deliver();
    return order;
  }

  /** ORG's newest subscription in our books, and the same one at the provider. */
  subscription() {
    return this.read(ORG, (db) =>
      db
        .selectFrom('billing.subscriptions')
        .selectAll()
        .where((eb) => eb.or([eb('end_reason', 'is', null), eb('end_reason', '<>', 'moved')]))
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow(),
    );
  }

  async atProvider(): Promise<SubscriptionRecord> {
    const id = (await this.subscription()).provider_subscription_id ?? '';
    const record = await this.provider.read({ kind: 'subscription', id });
    if (record?.kind !== 'subscription') throw new Error('the provider has no such subscription');
    return record;
  }

  /** The paid period ends and the provider renews. Answers the renewal's charge, if there is one. */
  async renews(): Promise<string> {
    const row = await this.subscription();
    this.h.clock.set(new Date(row.period_end.getTime() + 1_000));
    const charge = await this.driver.renew(row.provider_subscription_id ?? '');
    await this.sweep();
    await this.deliver();
    return charge ?? '';
  }

  events(orgId: OrgId): Array<[string, unknown]> {
    return this.h.events.forOrg(orgId).map((event) => [event.type, event.data]);
  }

  read<T>(orgId: OrgId, work: (db: BillingTransaction) => Promise<T>): Promise<T> {
    return withOrg(this.#database.db, orgId, (tx) => scoped(tx, work));
  }

  asPlatform<T>(work: (db: BillingTransaction) => Promise<T>): Promise<T> {
    return withPlatform(this.#database.db, (tx) => scoped(tx, work));
  }
}
