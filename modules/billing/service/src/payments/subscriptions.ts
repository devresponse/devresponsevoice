// An organization's subscription: the paid month a payment starts or renews, the terms its provider
// renews by, and its end (docs/design/billing-design.md, section 5). Ours decides: the provider is told
// what to charge next (`sendTerms`), and only a payment moves the paid period.
//
// The account (billing.accounts) says what the organization has now. It stays on its tier while a
// payment is late for a week and while a canceled one runs out, by the time alone (account.ts); the
// `billing.plan_due` job then writes that down, tells the other modules and sends the emails.

import {
  BILLING_LIMITS,
  BILLING_PAYMENTS,
  isVendorError,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { type PriceTerms, planTerms } from '../catalog/catalog.ts';
import { addMonths, localDate } from '../months.ts';
import { addNotice } from '../notices.ts';
import type { BillingLimitsService, LimitsChange, LimitsSnapshot } from '../service.ts';
import { type BillingDatabase, type BillingTransaction, type ChangeOf, scoped } from '../tables.ts';
import { holdingProvider, type OpenProvider, type PaymentDeps } from './deps.ts';
import { subscriptionLines } from './items.ts';

const DAY_MS = 86_400_000;
/** How far a provider's idea of a period may be from ours: the length of a month, on another day. */
export const PERIOD_SLACK_MS = 4 * DAY_MS;
/** The most accounts one run of `billing.plans_due` sends; the rest wait for the next run. */
export const PLANS_DUE_PER_RUN = 1_000;

export type SubscriptionRow = Selectable<BillingDatabase['billing.subscriptions']>;
export type EndReason = 'canceled' | 'unpaid' | 'provider' | 'replaced' | 'claim_lost' | 'deleted';

/** The organization's subscription that hasn't ended. */
export function liveSubscription(db: BillingTransaction, orgId: OrgId): Promise<SubscriptionRow | undefined> {
  return db
    .selectFrom('billing.subscriptions')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('status', '<>', 'ended')
    .executeTakeFirst();
}

export function subscriptionById(
  db: BillingTransaction,
  orgId: OrgId,
  id: string,
): Promise<SubscriptionRow | undefined> {
  return db
    .selectFrom('billing.subscriptions')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('id', '=', id)
    .executeTakeFirst();
}

/** A subscription by the provider's own ID, across organizations (as the platform). */
export async function subscriptionAt(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  providerSubscriptionId: string,
): Promise<SubscriptionRow | null> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.subscriptions')
        .selectAll()
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('provider_subscription_id', '=', providerSubscriptionId)
        .executeTakeFirst(),
    ),
  );
  return row ?? null;
}

export function changeSubscription(
  db: BillingTransaction,
  row: Pick<SubscriptionRow, 'org_id' | 'id'>,
  set: ChangeOf<'billing.subscriptions'>,
): Promise<unknown> {
  return db
    .updateTable('billing.subscriptions')
    .set(set)
    .where('org_id', '=', row.org_id)
    .where('id', '=', row.id)
    .execute();
}

/** Marks what renews as changed, so the provider is told. */
export const NEW_TERMS = { terms_version: sql<number>`terms_version + 1` };

// The account ----------------------------------------------------------------------------------------

type AccountChange = Partial<{
  state: string;
  plan_key: string | null;
  plan_version: number | null;
  price_id: string | null;
  cycle_start: Date;
  cycle_end: Date;
  cycle_anchor: Date;
  paid_through: Date | null;
  past_due_since: Date | null;
  trial_ends_at: Date | null;
}>;

export async function changeAccount(db: BillingTransaction, orgId: OrgId, set: AccountChange): Promise<void> {
  await db.updateTable('billing.accounts').set(set).where('org_id', '=', orgId).execute();
}

/** A trial ends when a payment starts a tier; its unused credits stay until they would have ended. */
async function endTrials(db: BillingTransaction, orgId: OrgId, now: Date): Promise<void> {
  await db
    .updateTable('billing.trials')
    .set({ ended_at: now })
    .where('org_id', '=', orgId)
    .where('ended_at', 'is', null)
    .execute();
}

const onPrice = (price: PriceTerms) => {
  if (price.plan === null) throw new Error(`${price.id} buys no tier`);
  return { plan_key: price.plan.key, plan_version: price.plan.version, price_id: price.id };
};

/**
 * The first payment: the paid month starts where the provider's period does, and the month of Free ends
 * there. When Free has started another month since, because the news came late, that month goes on as the
 * paid one, with the difference in credits.
 */
export async function startPaidMonth(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  bought: { price: PriceTerms; period: { start: Date; end: Date } },
): Promise<void> {
  const { start, end } = bought.period;
  const { cycleStart } = before.account;
  const monthEnd = addMonths(start, 1);
  const goesOn = start <= cycleStart;
  await db
    .updateTable('billing.periods')
    .set({ cycle_end: goesOn ? monthEnd : start })
    .where('org_id', '=', orgId)
    .where('cycle_start', '=', cycleStart)
    .execute();
  await endTrials(db, orgId, before.now);
  await changeAccount(db, orgId, {
    state: 'active',
    ...onPrice(bought.price),
    ...(goesOn ? {} : { cycle_start: start }),
    cycle_end: monthEnd,
    cycle_anchor: start,
    paid_through: end,
    past_due_since: null,
    trial_ends_at: null,
  });
}

/** A renewal was paid, in time or late: the tier goes on until the new period's end. */
export async function goOnPaid(
  db: BillingTransaction,
  before: LimitsSnapshot,
  orgId: OrgId,
  paid: { price: PriceTerms; until: Date; canceled: boolean },
): Promise<void> {
  await endTrials(db, orgId, before.now);
  await changeAccount(db, orgId, {
    state: paid.canceled ? 'canceled' : 'active',
    ...onPrice(paid.price),
    paid_through: paid.until,
    past_due_since: null,
    trial_ends_at: null,
  });
}

/**
 * Brings the month's credits up to what the account's terms give now, and says that they changed.
 * `before` may have been read after the tier ran out by itself, so the tier the account named counts as
 * the one before.
 */
export async function settleMonth(
  limits: BillingLimitsService,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  change: LimitsChange,
): Promise<LimitsSnapshot> {
  await limits.rollCycle(tx);
  if (change !== 'plan_ended' && change !== 'plan_canceled') await limits.fitMonth(tx);
  const { plan } = before.account;
  const terms =
    plan === null ? before.terms : await scoped(tx, (db) => planTerms(db, limits.catalog, plan.key, plan.version));
  return limits.announce(tx, { ...before, terms }, change);
}

const ON_FREE: AccountChange = {
  state: 'free',
  plan_key: null,
  plan_version: null,
  price_id: null,
  paid_through: null,
  past_due_since: null,
};

/**
 * Ends the subscription in our books, once the provider has ended it. What is paid for stays until its
 * end; an account with a late payment, or whose paid time is over, is on Free from now.
 */
export async function finishSubscription(
  { limits }: Pick<PaymentDeps, 'limits'>,
  tx: OrgTransaction,
  id: string,
  reason: EndReason,
): Promise<boolean> {
  const before = await limits.snapshot(tx, { lock: true });
  const { account, now } = before;
  const ended = await scoped(tx, async (db) => {
    const row = await subscriptionById(db, tx.orgId, id);
    if (row === undefined || row.status === 'ended') return false;
    await changeSubscription(db, row, {
      status: 'ended',
      ended_at: now,
      end_reason: row.cancel_at_end && reason === 'provider' ? 'canceled' : reason,
      next_price_id: null,
      next_extra_numbers: null,
      next_look_at: null,
    });
    if (account.state !== 'active' && account.state !== 'canceled' && account.state !== 'past_due') return true;
    const runsOn = account.state !== 'past_due' && account.paidThrough !== null && account.paidThrough > now;
    await changeAccount(db, tx.orgId, runsOn ? { state: 'canceled' } : ON_FREE);
    return true;
  });
  if (!ended) return false;
  const { state } = (await limits.snapshot(tx, { lock: true })).account;
  if (state !== account.state) await settleMonth(limits, tx, before, state === 'free' ? 'plan_ended' : 'plan_canceled');
  return true;
}

/** Ends it at the provider now, giving up what it owes, and then in our books. */
export async function endSubscription(deps: PaymentDeps, row: SubscriptionRow, reason: EndReason): Promise<void> {
  if (row.provider_subscription_id !== null) {
    const provider = holdingProvider(deps.adapters, row);
    if (provider?.renewals == null) throw new Error(`no provider here can end the subscription ${row.id}`);
    await provider.renewals.end(row.provider_subscription_id);
  }
  await withOrg(deps.db, row.org_id, (tx) => finishSubscription(deps, tx, row.id, reason));
}

// What renews ---------------------------------------------------------------------------------------------

/** What the next renewal charges: the terms that wait, or the same again. */
export const nextTerms = (row: SubscriptionRow) => ({
  priceId: row.next_price_id ?? row.price_id,
  extraNumbers: row.next_extra_numbers ?? row.extra_numbers,
});

/** Tells the provider what renews, when it has an older version. Answers whether it had to. */
export async function sendTerms(deps: PaymentDeps, orgId: OrgId, id: string): Promise<boolean> {
  const found = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const row = await subscriptionById(db, orgId, id);
      if (row === undefined || row.status === 'ended' || row.terms_sent >= row.terms_version) return null;
      return { row, lines: await subscriptionLines(db, deps.limits.catalog, nextTerms(row)) };
    }),
  );
  if (found === null || found.row.provider_subscription_id === null) return false;
  const { row, lines } = found;
  const provider = holdingProvider(deps.adapters, row);
  if (provider?.renewals == null) throw new Error(`no provider here renews the subscription ${row.id}`);
  await provider.renewals.set(found.row.provider_subscription_id, {
    lines,
    cancel: row.cancel_at_end,
    paused: row.paused_at !== null,
  });
  // Changed again meanwhile, perhaps by a copy that has told the provider already: it may now hold these
  // older terms, so they are sent once more.
  const sent = sql<number>`case when terms_version = ${row.terms_version} then terms_version else 0 end`;
  await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => changeSubscription(db, row, { terms_sent: sent })));
  return true;
}

/** Tells the provider at once; when it doesn't answer, the job does within minutes. */
export async function sendTermsSoon(deps: PaymentDeps, orgId: OrgId, id: string): Promise<void> {
  try {
    await sendTerms(deps, orgId, id);
  } catch (error) {
    if (!isVendorError(error)) throw error;
    deps.logger.warn("the provider doesn't have the new terms yet", { subscription_id: id, kind: error.kind });
  }
}

// What time alone does ------------------------------------------------------------------------------------

/** The organizations whose payment is late, whose canceled plan ran out, or that never paid (as the platform). */
export async function plansDue(db: Kysely<VoiceDatabase>, now: Date, limit = PLANS_DUE_PER_RUN): Promise<OrgId[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.accounts as a')
        .leftJoin('billing.subscriptions as s', (join) =>
          join.onRef('s.org_id', '=', 'a.org_id').on('s.status', '=', 'late'),
        )
        .select('a.org_id')
        .where((eb) =>
          eb.or([
            eb('a.state', '=', 'past_due'),
            eb.and([eb('a.state', '=', 'canceled'), eb('a.paid_through', '<=', now)]),
            eb('s.late_since', '<=', new Date(now.getTime() - BILLING_PAYMENTS.LATE_ENDS_DAYS * DAY_MS)),
          ]),
        )
        .orderBy('a.org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

/** Sends the reminder that is due, moves the account to Free, or ends a subscription nobody pays. */
export async function lookAtPlan(
  deps: PaymentDeps,
  orgId: OrgId,
): Promise<'ended' | 'moved_to_free' | 'reminded' | 'nothing'> {
  const { row, account, now } = await withOrg(deps.db, orgId, async (tx) => {
    const { account, now } = await deps.limits.snapshot(tx);
    return { row: await scoped(tx, (db) => liveSubscription(db, orgId)), account, now };
  });
  const unpaid =
    row?.late_since != null && row.late_since.getTime() + BILLING_PAYMENTS.LATE_ENDS_DAYS * DAY_MS <= now.getTime();
  const ranOut = account.state === 'canceled' && account.paidThrough !== null && account.paidThrough <= now;
  if (row !== undefined && (unpaid || ranOut)) {
    // Also when the provider was told to end it by itself: one that never heard so would charge again.
    await endSubscription(deps, row, unpaid ? 'unpaid' : 'canceled');
    return 'ended';
  }
  return withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const { account, terms, effect, timeZone, now } = before;
    if (account.state === 'canceled' && account.paidThrough !== null && account.paidThrough <= now) {
      await scoped(tx, (db) => changeAccount(db, orgId, ON_FREE));
      await settleMonth(deps.limits, tx, before, 'plan_ended');
      return 'moved_to_free';
    }
    if (account.state !== 'past_due' || account.pastDueSince === null || account.plan === null) return 'nothing';
    const since = account.pastDueSince;
    const { plan } = account;
    const days = Math.floor((now.getTime() - since.getTime()) / DAY_MS);
    const key = (what: string) => `late:${since.toISOString()}:${what}`;
    const name = (await scoped(tx, (db) => planTerms(db, deps.limits.catalog, plan.key, plan.version))).name;
    if (days >= BILLING_LIMITS.PAST_DUE_GRACE_DAYS) {
      await scoped(tx, async (db) => {
        await changeAccount(db, orgId, ON_FREE);
        await addNotice(db, { orgId, kind: 'payment_moved_to_free', key: key('free'), data: { plan: name }, now });
      });
      await settleMonth(deps.limits, tx, before, 'plan_ended');
      return 'moved_to_free';
    }
    const due = BILLING_PAYMENTS.LATE_REMINDER_DAYS.findLast((day) => days >= day);
    if (due === undefined || effect.graceEndsAt === null) return 'nothing';
    const data = { plan: terms.name, until: localDate(effect.graceEndsAt, timeZone) };
    const isNew = await scoped(tx, (db) =>
      addNotice(db, { orgId, kind: 'payment_late', key: key(`day_${due}`), data, now }),
    );
    return isNew ? 'reminded' : 'nothing';
  });
}
