// Automatic top-up (docs/design/billing-design.md, sections 4 and 8). An owner says which pack, below how
// many credits, and the most to charge in a month; from then on the card of their plan is charged for the
// pack when the credits left fall below that number. It is off until an owner turns it on.
//
// - `billing.top_ups` finds the organizations to look at each minute, and `billing.top_up` decides under the
//   lock on the account. One charge at a time: an order of this kind blocks the next until it is settled.
// - It rests while the plan is canceled or late, the organization is suspended, a payment is disputed, a
//   month waits to be renewed, or the nightly check found balances or payments that don't agree. It goes on by itself, but never with another plan than the owner said yes to.
// - A refused charge is given up at once and tried again hours later. After three in a row it goes off. It
//   goes off too when credits are paid back or the bank takes a payment back.

import {
  BILLING_TOP_UPS,
  DomainError,
  isVendorError,
  MILLI_PER_CREDIT,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { ensureCatalog } from '../catalog/apply.ts';
import type { Catalog, PackTerms } from '../catalog/catalog.ts';
import { topUpsPaused } from '../checks/findings.ts';
import { creditBalance } from '../credits/ledger.ts';
import { moneyText } from '../money.ts';
import { addNotice } from '../notices.ts';
import type { BillingLimitsService, LimitsSnapshot } from '../service.ts';
import { type BillingDatabase, type BillingTransaction, type ChangeOf, scoped } from '../tables.ts';
import { credits } from '../views.ts';
import { lookAtCardOrder } from './changes.ts';
import { savedCustomer } from './customers.ts';
import { holdingProvider, isRefusal, type OpenProvider, type PaymentDeps } from './deps.ts';
import { insertOrder, newBuyerLeft, type OrderRow } from './orders.ts';
import { orderDescription, settleCharge } from './settle.ts';
import { liveSubscription } from './subscriptions.ts';
import { salesTax } from './tax.ts';

/** The most organizations one run of `billing.top_ups` sends; the rest wait for the next run. */
export const TOP_UPS_PER_RUN = 1_000;

type TopUpRow = Selectable<BillingDatabase['billing.auto_top_ups']>;
/** Why it goes off though nobody switched it off. */
type StopReason = 'card' | 'pack' | 'refund';

const selectTopUp = (db: BillingTransaction, orgId: OrgId): Promise<TopUpRow | undefined> =>
  db.selectFrom('billing.auto_top_ups').selectAll().where('org_id', '=', orgId).executeTakeFirst();

const changeTopUp = (db: BillingTransaction, orgId: OrgId, set: ChangeOf<'billing.auto_top_ups'>): Promise<unknown> =>
  db.updateTable('billing.auto_top_ups').set(set).where('org_id', '=', orgId).execute();

/** What the month's top-ups came to, before sales tax: paid, or being paid now. */
async function spentThisMonth(db: BillingTransaction, { account }: LimitsSnapshot, orgId: OrgId): Promise<number> {
  const row = await db
    .selectFrom('billing.orders')
    .select((eb) => eb.fn.sum<string | null>('amount_minor').as('sum'))
    .where('org_id', '=', orgId)
    .where('kind', '=', 'top_up')
    .where('status', 'in', ['open', 'failed', 'review', 'paid'])
    .where('created_at', '>=', account.cycleStart)
    .executeTakeFirst();
  return Number(row?.sum ?? 0);
}

// How it works for an organization ------------------------------------------------------------------------

export interface TopUpInput {
  enabled: boolean;
  /** The id of a pack on sale. */
  pack?: string | undefined;
  belowCredits?: number | undefined;
  monthMaxMinor?: number | undefined;
  /** The kit user who says so. */
  by: string;
}

const invalid = (detail: string): DomainError => new DomainError('invalid_input', detail);

function checked(catalog: Catalog, currency: string, input: TopUpInput) {
  const { pack: packId, belowCredits, monthMaxMinor } = input;
  if (packId === undefined || belowCredits === undefined || monthMaxMinor === undefined) {
    throw invalid('Pass pack, below_credits and month_max_minor to switch automatic top-up on.');
  }
  const pack = catalog.packs.find((one) => one.id === packId && one.onSale && one.currency === currency);
  if (pack === undefined) throw invalid("This pack isn't on sale: pass the id of a pack of /v1/billing/plans.");
  const inPack = pack.creditsMilli / MILLI_PER_CREDIT;
  // Below more than the pack holds, one charge would bring the next at once.
  if (belowCredits > inPack) throw invalid(`below_credits can be ${inPack} at most: what the pack holds.`);
  if (monthMaxMinor < pack.amountMinor) throw invalid('month_max_minor must be enough for one pack.');
  return { pack, belowCredits, monthMaxMinor };
}

/** Switches it on as the owner says, or off. */
export async function setTopUp(limits: BillingLimitsService, tx: OrgTransaction, input: TopUpInput): Promise<void> {
  const { orgId } = tx;
  const { account, effect, now } = await limits.snapshot(tx, { lock: true });
  await scoped(tx, async (db) => {
    const changed = { changed_by: input.by, changed_at: now };
    if (!input.enabled) {
      await changeTopUp(db, orgId, { enabled: false, stopped: null, refused: 0, next_try_at: null, ...changed });
      return;
    }
    const { pack, belowCredits, monthMaxMinor } = checked(limits.catalog, account.currency, input);
    if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
    const subscription = await liveSubscription(db, orgId);
    if (subscription === undefined || account.state !== 'active') {
      throw new DomainError('conflict', 'Automatic top-up charges the card of a paid plan. Choose a plan first.');
    }
    const set = {
      enabled: true,
      subscription_id: subscription.id,
      pack_id: pack.id,
      below_milli: belowCredits * MILLI_PER_CREDIT,
      month_max_minor: monthMaxMinor,
      currency: account.currency,
      refused: 0,
      next_try_at: null,
      stopped: null,
      ...changed,
    };
    await db
      .insertInto('billing.auto_top_ups')
      .values({ org_id: orgId, ...set })
      .onConflict((oc) => oc.column('org_id').doUpdateSet(set))
      .execute();
  });
}

/** How it works now, for the account's page; null when nobody ever set it. */
export async function topUpView(tx: OrgTransaction, catalog: Catalog, snapshot: LimitsSnapshot) {
  return scoped(tx, async (db) => {
    const row = await selectTopUp(db, tx.orgId);
    if (row === undefined) return null;
    const pack = await soldPackTerms(db, catalog, row.pack_id);
    const live = await liveSubscription(db, tx.orgId);
    const samePlan = live?.id === row.subscription_id;
    const { currency } = row;
    return {
      enabled: row.enabled && samePlan,
      pack: row.pack_id,
      pack_credits: credits(pack.creditsMilli),
      pack_amount: { amount_minor: pack.amountMinor, currency },
      below_credits: credits(Number(row.below_milli)),
      month_max: { amount_minor: Number(row.month_max_minor), currency },
      month_spent: { amount_minor: await spentThisMonth(db, snapshot, tx.orgId), currency },
      stopped: row.enabled && !samePlan ? ('plan' as const) : (row.stopped as StopReason | null),
    };
  });
}

async function soldPackTerms(
  db: BillingTransaction,
  catalog: Catalog,
  id: string,
): Promise<Pick<PackTerms, 'creditsMilli' | 'amountMinor'>> {
  const known = catalog.packs.find((one) => one.id === id);
  if (known !== undefined) return known;
  // Set by a newer release, which has a pack this one doesn't know.
  const row = await db.selectFrom('billing.packs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  return { creditsMilli: Number(row.credits_milli), amountMinor: Number(row.amount_minor) };
}

// Charging ---------------------------------------------------------------------------------------------------

export type TopUpOutcome =
  /** Enough credits, off, or not time yet. */
  | 'nothing'
  /** Something else has to pass first: a cancellation, a dispute, a suspension, an operator. */
  | 'rests'
  /** The month's most is reached. */
  | 'limit'
  | 'stopped'
  | 'charged'
  | 'refused'
  /** The provider hasn't answered: `billing.payments` finds out what became of the charge. */
  | 'waits';

/** The organizations whose credits are below their number, for the job to look at (as the platform). */
export async function topUpsDue(db: Kysely<VoiceDatabase>, now: Date, limit = TOP_UPS_PER_RUN): Promise<OrgId[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.auto_top_ups as t')
        .innerJoin('billing.accounts as a', 'a.org_id', 't.org_id')
        .innerJoin('billing.subscriptions as s', (join) =>
          join.onRef('s.org_id', '=', 't.org_id').onRef('s.id', '=', 't.subscription_id'),
        )
        .select('t.org_id')
        .where('t.enabled', '=', true)
        .where((eb) => eb.or([eb('t.next_try_at', 'is', null), eb('t.next_try_at', '<=', now)]))
        .where('a.state', '=', 'active')
        .where('a.cycle_end', '>', now)
        .where('s.status', '=', 'active')
        .where(
          sql<boolean>`not exists (select 1 from billing.orders o
            where o.org_id = t.org_id and o.kind = 'top_up' and o.status in ('open', 'failed'))`,
        )
        .where(
          sql<boolean>`t.below_milli > coalesce((select sum(l.remaining) from billing.credit_lots l
            where l.org_id = t.org_id and l.remaining > 0 and l.frozen_at is null
              and l.starts_at <= ${now} and (l.expires_at is null or l.expires_at > ${now})), 0)`,
        )
        .orderBy('t.org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

/** Charges the card for one pack when the credits are below the owner's number. */
export async function topUp(deps: PaymentDeps, orgId: OrgId): Promise<TopUpOutcome> {
  if (await topUpsPaused(deps.db)) return 'rests';
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  const next = await withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    return scoped(tx, (db) => decide(db, deps, orgId, before));
  });
  if (typeof next === 'string') return next;
  const { order, provider } = next;
  try {
    const customerId = await savedCustomer(deps, provider, orgId, null);
    const amount = { amountMinor: Number(order.amount_minor), currency: order.currency };
    const charge = await provider.charge({
      orderId: order.id,
      orgId,
      customerId,
      description: next.description,
      amount,
      tax: await salesTax(deps, provider, orgId, amount),
      startedBy: 'agreement',
    });
    await settleCharge(deps, provider, charge);
    if (charge.status === 'paid') return 'charged';
    if (charge.status !== 'failed') return 'waits';
    // Nobody is there to pay it by hand, and the next try is a charge of its own.
    await lookAtCardOrder(deps, provider, { ...order, charge_id: charge.id });
    return 'refused';
  } catch (error) {
    if (!isVendorError(error)) throw error;
    deps.logger.warn("the payment provider doesn't answer", {
      order_id: order.id,
      provider: error.adapter,
      kind: error.kind,
    });
    if (!isRefusal(error)) return 'waits';
    // It counts as a refused card: tried every minute, it would never end and nobody would hear of it.
    await withOrg(deps.db, orgId, async (tx) => {
      const { now } = await deps.limits.snapshot(tx, { lock: true });
      await scoped(tx, (db) => topUpRefused(db, orgId, now));
    });
    return 'refused';
  }
}

async function decide(
  db: BillingTransaction,
  deps: PaymentDeps,
  orgId: OrgId,
  before: LimitsSnapshot,
): Promise<TopUpOutcome | { order: OrderRow; provider: OpenProvider; description: string }> {
  const { account, effect, now } = before;
  const row = await selectTopUp(db, orgId);
  if (row === undefined || !row.enabled || (row.next_try_at !== null && row.next_try_at > now)) return 'nothing';
  const subscription = await liveSubscription(db, orgId);
  if (subscription?.id !== row.subscription_id || subscription.status !== 'active') return 'rests';
  if (account.state !== 'active' || effect.suspended || account.cycleEnd <= now) return 'rests';
  if ((await creditBalance(db, orgId, now)).remaining >= Number(row.below_milli)) return 'nothing';
  const busy = await db
    .selectFrom('billing.orders')
    .select('id')
    .where('org_id', '=', orgId)
    .where('kind', '=', 'top_up')
    .where('status', 'in', ['open', 'failed'])
    .executeTakeFirst();
  if (busy !== undefined) return 'waits';
  const disputed = await db
    .selectFrom('billing.disputes')
    .select('id')
    .where('org_id', '=', orgId)
    .where('status', '=', 'open')
    .limit(1)
    .executeTakeFirst();
  if (disputed !== undefined) return 'rests';

  const { catalog } = deps.limits;
  const pack = catalog.packs.find((one) => one.id === row.pack_id && one.onSale && one.currency === account.currency);
  if (pack === undefined) {
    await stop(db, orgId, 'pack', now);
    return 'stopped';
  }
  const monthMax = Number(row.month_max_minor);
  const monthLeft = monthMax - (await spentThisMonth(db, before, orgId));
  const newBuyer = await newBuyerLeft(db, orgId, now);
  if (pack.amountMinor > monthLeft || (newBuyer !== null && pack.amountMinor > newBuyer)) {
    await changeTopUp(db, orgId, { next_try_at: account.cycleEnd });
    const kind = pack.amountMinor > monthLeft ? 'top_up_month_max' : 'top_up_new_buyer';
    const data = { month_max: moneyText({ amountMinor: monthMax, currency: account.currency }) };
    await addNotice(db, { orgId, kind, key: `top_up:${account.cycleStart.toISOString()}`, data, now });
    return 'limit';
  }
  const provider = holdingProvider(deps.adapters, subscription);
  if (provider === null) {
    const { provider: id, mode } = subscription;
    deps.logger.warn("this server has no keys for a payment provider's work", { org_id: orgId, provider: id, mode });
    return 'rests';
  }
  const { amountMinor, currency } = pack;
  const amount = { amountMinor, currency };
  const order = await insertOrder(db, { orgId, kind: 'top_up', itemId: pack.id, amount, by: null, provider, now });
  return { order, provider, description: await orderDescription(db, deps, order) };
}

// What became of a charge (settle.ts, under the lock on the account) ---------------------------------------------

/** A top-up was paid: refusals before it count no more. */
export async function topUpPaid(db: BillingTransaction, orgId: OrgId): Promise<void> {
  await changeTopUp(db, orgId, { refused: 0, next_try_at: null });
}

/** The card was refused for a top-up. The third time in a row it goes off, and the billing managers are told. */
export async function topUpRefused(db: BillingTransaction, orgId: OrgId, now: Date): Promise<void> {
  const row = await selectTopUp(db, orgId);
  if (row === undefined || !row.enabled) return;
  const refused = row.refused + 1;
  const next = new Date(now.getTime() + BILLING_TOP_UPS.RETRY_MS);
  await changeTopUp(db, orgId, { refused, next_try_at: next });
  if (refused >= BILLING_TOP_UPS.REFUSALS) await stop(db, orgId, 'card', now);
}

/**
 * Credits were paid back, or the bank took a payment back. Without them the balance may be below the owner's
 * number, and the same card would be charged again within a minute: it goes off until an owner wants it again.
 */
export async function topUpTakenBack(db: BillingTransaction, orgId: OrgId, now: Date): Promise<void> {
  if ((await selectTopUp(db, orgId))?.enabled === true) await stop(db, orgId, 'refund', now);
}

async function stop(db: BillingTransaction, orgId: OrgId, why: StopReason, now: Date): Promise<void> {
  await changeTopUp(db, orgId, { enabled: false, stopped: why, next_try_at: null });
  await addNotice(db, { orgId, kind: `top_up_off_${why}`, key: `top_up_off:${now.toISOString()}`, data: {}, now });
}
