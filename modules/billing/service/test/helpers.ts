// Test helpers: a BillingLimitsService over the test database with a clock the test moves, the
// contracts' FakeEventSink, seeding an account and its cycle as the provider's webhooks or the
// operator would have left them, and clearing W1-LIM's tables between tests.

import type { Services } from '@devresponse/voice-api-kit';
import type { OrgId } from '@devresponse/voice-contracts';
import { type FakeEventSink, FakeMailer, FakePeopleDirectory } from '@devresponse/voice-contracts/fakes';
import type { BillingLimitsAccountSeed, BillingLimitsDriver } from '@devresponse/voice-contracts/suites';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, sendNothing, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { type Kysely, sql } from 'kysely';
import { DEFAULT_CURRENCY, type LimitsAllowances } from '../src/plans.ts';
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
}

export function harness(options: { freePlan?: LimitsAllowances; clock?: ManualClock } = {}): Harness {
  const clock = options.clock ?? new ManualClock();
  const events = new ModuleEventSink({ now: clock.now });
  const limits = new BillingLimitsService({
    events,
    now: clock.now,
    ...(options.freePlan === undefined ? {} : { freePlan: options.freePlan }),
  });
  return { limits, events, clock, people: new FakePeopleDirectory({ now: clock.now }), mailer: new FakeMailer() };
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

/** Deletes every row of the limits tables and the billing outbox and lifts every suspension, as the platform. */
export async function clearLimits(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await scoped(tx, async (db) => {
      await db.deleteFrom('billing.credit_entries').execute();
      await db.deleteFrom('billing.credit_lots').execute();
      await db.deleteFrom('billing.credit_holds').execute();
      await db.deleteFrom('billing.usage').execute();
      await db.deleteFrom('billing.alerts').execute();
      await db.deleteFrom('billing.counted_calls').execute();
      await db.deleteFrom('billing.text_counts').execute();
      await db.deleteFrom('billing.live_calls').execute();
      await db.deleteFrom('billing.periods').execute();
      await db.deleteFrom('billing.accounts').execute();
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

/**
 * Writes the organization's account and current cycle as BillingLimitsDriver.seedAccount describes,
 * replacing what it had, with no call in progress; and its suspension on its `orgs` row (contracts
 * Q255). The cycles are counted from the seeded cycle's end (cycle_anchor).
 */
export async function seedAccount(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: BillingLimitsAccountSeed,
): Promise<void> {
  await ensureOrg(database, orgId);
  const prices = seed.plan?.overage ?? null;
  const currency = seed.cap?.currency ?? prices?.perMinute.currency ?? DEFAULT_CURRENCY;
  const allowances =
    seed.plan === null
      ? null
      : JSON.stringify({
          voice_minutes: seed.plan.voiceMinutes,
          text_segments: seed.plan.textSegments,
          transfers: seed.plan.transfers,
          phone_numbers: seed.plan.phoneNumbers ?? 0,
        });
  const managed = seed.state === 'managed';
  await withPlatform(database.db, async (tx) => {
    await scoped(tx, (db) => seedRows(db));
    await inModule(tx, 'core', (db) =>
      db
        .updateTable('core.orgs')
        .set({ operator_suspended_at: seed.suspended ? sql<Date>`now()` : null })
        .where('id', '=', orgId)
        .execute(),
    );
  });

  async function seedRows(db: Parameters<Parameters<typeof scoped>[1]>[0]): Promise<void> {
    for (const table of [
      'billing.alerts',
      'billing.counted_calls',
      'billing.text_counts',
      'billing.live_calls',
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
        currency,
        cycle_start: seed.cycleStart,
        cycle_end: seed.cycleEnd,
        cycle_anchor: seed.cycleEnd,
        cap_minor: seed.cap?.amountMinor ?? null,
        managed_allowances: managed ? allowances : null,
        plan_allowances: managed ? null : allowances,
        overage_prices:
          prices === null
            ? null
            : JSON.stringify({
                per_minute: prices.perMinute.amountMinor,
                per_text_segment: prices.perTextSegment.amountMinor,
                per_transfer: prices.perTransfer.amountMinor,
              }),
        call_limit_seconds: seed.plan?.callLimitSeconds ?? null,
        outbound: seed.plan?.outbound ?? 'off',
        overage_allowed: managed ? seed.overageAllowed : false,
        past_due_since: seed.state === 'past_due' ? (seed.pastDueSince ?? null) : null,
        paid_until: seed.state === 'canceled' ? (seed.paidUntil ?? seed.cycleEnd) : null,
        price_id: null,
        provider: null,
        provider_customer_id: null,
        provider_subscription_id: null,
      })
      .execute();
    await db
      .insertInto('billing.periods')
      .values({
        org_id: orgId,
        cycle_start: seed.cycleStart,
        cycle_end: seed.cycleEnd,
        included_seconds: (seed.plan?.voiceMinutes ?? 0) * 60,
        used_seconds: seed.used.allowanceSeconds,
        overage_seconds: seed.used.overageSeconds,
        own_key_seconds: seed.used.ownKeySeconds,
        outbound_seconds: seed.used.outboundSeconds,
        sms_segments: seed.used.textSegments,
        own_key_sms_segments: seed.used.ownKeyTextSegments,
        transfers: seed.used.transfers,
        currency,
      })
      .execute();
  }
}

/** The suite's driver over the test database (BillingLimitsDriver): each call its own transaction. */
export function driverFor(database: TestDatabaseHandle, h: Harness): BillingLimitsDriver {
  return {
    inTransaction: async (orgId, work) => {
      await ensureOrg(database, orgId);
      return database.driver.inTransaction(orgId, work);
    },
    setNow: (at) => h.clock.set(at),
    seedAccount: (orgId, seed) => seedAccount(database, orgId, seed),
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
        adapterFor: () => {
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
    domains: { limits: h.limits, events: h.events, people: h.people },
  };
}
