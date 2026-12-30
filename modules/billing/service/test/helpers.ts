// Test helpers: a BillingLimitsService over the test database with a clock the test moves, the
// contracts' FakeEventSink, seeding an account and its cycle as the provider's webhooks or the
// operator would have left them, and clearing W1-LIM's tables between tests.

import type { Services } from '@devresponse/voice-api-kit';
import type { ManagedTerms, OrgId } from '@devresponse/voice-contracts';
import {
  FakeBillingProvider,
  type FakeEventSink,
  FakeMailer,
  FakePeopleDirectory,
  FakePlanRoles,
} from '@devresponse/voice-contracts/fakes';
import type { BillingLimitsAccountSeed, BillingLimitsDriver } from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { type Kysely, sql } from 'kysely';
import { managedMilli, storedAllowances } from '../src/account.ts';
import { ensureCatalog } from '../src/catalog/apply.ts';
import { type Catalog, catalog } from '../src/catalog/catalog.ts';
import { grantCredits } from '../src/credits/ledger.ts';
import { DEFAULT_CURRENCY } from '../src/months.ts';
import { BillingLimitsService } from '../src/service.ts';
import { scoped } from '../src/tables.ts';

/** A clock a test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-09T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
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

export interface Harness {
  limits: BillingLimitsService;
  events: FakeEventSink;
  clock: ManualClock;
  people: FakePeopleDirectory;
  mailer: FakeMailer;
  planRoles: FakePlanRoles;
}

export function harness(options: { catalog?: Catalog; clock?: ManualClock } = {}): Harness {
  const clock = options.clock ?? new ManualClock();
  const events = new ModuleEventSink({ now: clock.now });
  const limits = new BillingLimitsService({
    events,
    now: clock.now,
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
  });
  return {
    limits,
    events,
    clock,
    people: new FakePeopleDirectory({ now: clock.now }),
    mailer: new FakeMailer(),
    planRoles: new FakePlanRoles(),
  };
}

/** Inserts the organization's `orgs` row unless it has one, as the operator enabling Voice. */
export async function ensureOrg(
  database: TestDatabaseHandle,
  orgId: OrgId,
  timezone = 'America/Toronto',
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) =>
      db
        .insertInto('core.orgs')
        .values({ id: orgId, name: `Test ${orgId}`, timezone, locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute(),
    ),
  );
}

/** Suspends the organization, or lifts it, as an operator does. */
export async function suspendOrg(database: TestDatabaseHandle, orgId: OrgId, isSuspended = true): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) =>
      db
        .updateTable('core.orgs')
        .set({ operator_suspended_at: isSuspended ? sql<Date>`now()` : null })
        .where('id', '=', orgId)
        .execute(),
    ),
  );
}

/** Deletes every row of the limits tables and the billing outbox and lifts every suspension, as the platform. */
export async function clearLimits(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await scoped(tx, async (db) => {
      await db.deleteFrom('billing.checks').execute();
      await db.deleteFrom('billing.findings').execute();
      await db.deleteFrom('billing.refunds').execute();
      await db.deleteFrom('billing.disputes').execute();
      await db.deleteFrom('billing.invoices').execute();
      await db.deleteFrom('billing.orders').execute();
      await db.deleteFrom('billing.auto_top_ups').execute();
      await db.deleteFrom('billing.subscriptions').execute();
      await db.deleteFrom('billing.provider_exits').execute();
      await db.deleteFrom('billing.promo_redemptions').execute();
      await db.deleteFrom('billing.promo_attempts').execute();
      await db.deleteFrom('billing.promo_codes').execute();
      await db.deleteFrom('billing.promo_campaigns').execute();
      await db.deleteFrom('billing.provider_customers').execute();
      await db.deleteFrom('billing.provider_messages').execute();
      await db.deleteFrom('billing.credit_entries').execute();
      await db.deleteFrom('billing.credit_lots').execute();
      await db.deleteFrom('billing.credit_holds').execute();
      await db.deleteFrom('billing.credit_gifts').execute();
      await db.deleteFrom('billing.usage').execute();
      await db.deleteFrom('billing.alerts').execute();
      await db.deleteFrom('billing.counted_calls').execute();
      await db.deleteFrom('billing.live_calls').execute();
      await db.deleteFrom('billing.periods').execute();
      await db.deleteFrom('billing.accounts').execute();
      await db.deleteFrom('billing.plan_pushes').execute();
      await db.deleteFrom('billing.notices').execute();
      await db.deleteFrom('billing.trials').execute();
      await db.deleteFrom('billing.product_holds').execute();
      await db.deleteFrom('billing.enrolments').execute();
      await db.deleteFrom('billing.outbox').execute();
    });
    await inModule(tx, 'core', (db) =>
      db.updateTable('core.orgs').set({ operator_suspended_at: null, kit_status: 'active' }).execute(),
    );
  });
}

/**
 * Empties the catalog's tables, as the database's owner: the application itself may not delete a sold
 * version.
 */
export async function clearCatalog(database: TestDatabaseHandle): Promise<void> {
  await sql`truncate billing.catalog_runs, billing.rates, billing.packs, billing.prices, billing.plan_versions, billing.plans cascade`.execute(
    database.owner,
  );
}

/** The billing module's internal events (billing.outbox), oldest first, of one type if given. */
export async function outboxEvents(
  database: TestDatabaseHandle,
  type?: string,
): Promise<
  Array<{
    org_id: string | null;
    type: string;
    aggregate_type: string;
    aggregate_id: string;
    payload: Record<string, unknown>;
  }>
> {
  return withPlatform(database.db, (tx) =>
    scoped(tx, (db) => {
      let query = db
        .selectFrom('billing.outbox')
        .select(['org_id', 'type', 'aggregate_type', 'aggregate_id', 'payload'])
        .orderBy('occurred_at')
        .orderBy('id');
      if (type !== undefined) query = query.where('type', '=', type);
      return query.execute() as Promise<
        Array<{
          org_id: string | null;
          type: string;
          aggregate_type: string;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>
      >;
    }),
  );
}

/** An `active` Pro account with a month from 15 November, paid until its end, with these changes. */
export function accountSeed(changes: Partial<BillingLimitsAccountSeed> = {}): BillingLimitsAccountSeed {
  return {
    state: 'active',
    plan: 'pro',
    managed: null,
    cycleStart: new Date('2026-11-15T17:00:00Z'),
    cycleEnd: new Date('2026-12-15T17:00:00Z'),
    pastDueSince: null,
    paidUntil: ['active', 'past_due', 'canceled'].includes(changes.state ?? 'active')
      ? new Date('2026-12-15T17:00:00Z')
      : null,
    trialEndsAt: null,
    suspended: false,
    remainingMilli: 100_000,
    usedMilli: 0,
    outboundMilli: 0,
    ...changes,
  };
}

/** Managed terms that bring `credits` a month, with outbound. */
export function managedFor(credits: number): ManagedTerms {
  return {
    allowances: { voiceMinutes: 0, textSegments: 0, transfers: 0, phoneNumbers: 0, aiCredits: credits },
    callLimitSeconds: null,
    outboundAllowed: true,
  };
}

/**
 * Writes the organization's account, month and credits as BillingLimitsDriver.seedAccount describes,
 * replacing what it had, with no call in progress; and its suspension on its `orgs` row (contracts
 * Q255). Later months are counted from the seeded one's end (cycle_anchor).
 */
export async function seedAccount(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: BillingLimitsAccountSeed,
  known: Catalog = catalog,
): Promise<void> {
  await ensureOrg(database, orgId);
  // A paid account names a version of its tier, which has to be in the database.
  await ensureCatalog(database.db, catalog, new Date('2026-01-01T00:00:00Z'));
  const onTier = seed.state !== 'free' && seed.state !== 'managed';
  const plan = onTier ? known.onSale(seed.plan) : undefined;
  const included =
    seed.state === 'trial'
      ? known.file.trial.credits * 1_000
      : seed.managed !== null
        ? managedMilli(known, seed.managed.allowances)
        : ((plan ?? known.free).creditsMilli ?? 0);
  await withPlatform(database.db, async (tx) => {
    await scoped(tx, async (db) => {
      for (const table of [
        'billing.alerts',
        'billing.counted_calls',
        'billing.live_calls',
        'billing.credit_entries',
        'billing.usage',
        'billing.credit_holds',
        'billing.credit_lots',
        'billing.periods',
        'billing.accounts',
      ] as const) {
        await db.deleteFrom(table).where('org_id', '=', orgId).execute();
      }
      await db
        .insertInto('billing.accounts')
        .values({
          org_id: orgId,
          state: seed.state,
          currency: DEFAULT_CURRENCY,
          cycle_start: seed.cycleStart,
          cycle_end: seed.cycleEnd,
          cycle_anchor: seed.cycleEnd,
          credited_cycle: seed.cycleStart,
          managed_allowances: seed.managed === null ? null : JSON.stringify(storedAllowances(seed.managed.allowances)),
          call_limit_seconds: seed.managed?.callLimitSeconds ?? null,
          outbound: seed.managed?.outboundAllowed === true ? 'all' : 'off',
          past_due_since: seed.pastDueSince,
          plan_key: plan?.key ?? null,
          plan_version: plan?.version ?? null,
          trial_ends_at: seed.trialEndsAt,
          paid_through: seed.paidUntil,
        })
        .execute();
      await db
        .insertInto('billing.periods')
        .values({
          org_id: orgId,
          cycle_start: seed.cycleStart,
          cycle_end: seed.cycleEnd,
          included_milli: included,
          used_milli: seed.usedMilli,
          outbound_milli: seed.outboundMilli,
          currency: DEFAULT_CURRENCY,
        })
        .execute();
      await grantCredits(db, {
        orgId,
        kind: seed.state === 'trial' ? 'trial' : 'plan',
        milli: seed.remainingMilli,
        startsAt: seed.cycleStart,
        expiresAt: seed.trialEndsAt ?? new Date(seed.cycleEnd.getTime() + 86_400_000),
        sourceKey: `cycle:${seed.cycleStart.toISOString()}`,
        now: seed.cycleStart,
      });
    });
    await inModule(tx, 'core', (db) =>
      db
        .updateTable('core.orgs')
        .set({ operator_suspended_at: seed.suspended ? sql<Date>`now()` : null })
        .where('id', '=', orgId)
        .execute(),
    );
  });
}

/** The suite's driver over the test database (BillingLimitsDriver): each call its own transaction. */
export function driverFor(database: TestDatabaseHandle, h: Harness): BillingLimitsDriver {
  return {
    inTransaction: async (orgId, work) => {
      await ensureOrg(database, orgId);
      return database.driver.inTransaction(orgId, work);
    },
    setNow: (at) => h.clock.set(at),
    seedAccount: (orgId, seed) => seedAccount(database, orgId, seed, h.limits.catalog),
  };
}

/** The server's `Services` for a test, with this package's `limits` and the fakes. */
export function servicesFor(
  database: TestDatabaseHandle,
  h: Harness,
  options: { send?: JobSender; logger?: Logger; adapters?: Services['adapters'] } = {},
): Services {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters:
      options.adapters ??
      ({
        adapterFor: (dependency: string) => {
          // Nothing is for sale, as on a server without a payment provider's keys.
          if (dependency === 'payments') return new FakeBillingProvider({ mode: null });
          throw new Error('no adapter in this test');
        },
      } as unknown as Services['adapters']),
    jobs: {
      send: inModuleSend(options.send ?? sendNothing()),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: h.clock.now,
    logger: options.logger ?? silentLogger,
    domains: { limits: h.limits, events: h.events, people: h.people, planRoles: h.planRoles },
  };
}
