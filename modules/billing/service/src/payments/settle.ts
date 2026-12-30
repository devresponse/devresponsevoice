// What a provider's record changes here (docs/design/billing-design.md, sections 5 and 8). `lookAt` reads
// one record as it is now and settles it: a webhook, the job that asks because no message came, and a
// request that has just paid all come this way. So it can run twice, late, or for an older message, and
// changes something once.
//
// - Each step runs under the lock on the organization's account, in one transaction with the credits, the
//   tier and the invoice it brings.
// - A paid charge stays paid, and an ended subscription stays ended, whatever an older read says.
// - A payment that isn't the one the order asked for changes nothing: the order waits in `review`, and the
//   error log pages an operator.

import {
  BILLING_LIMITS,
  BILLING_PAYMENTS,
  type ChargeRecord,
  type CheckoutRecord,
  moneyToJson,
  type OrgId,
  type OrgTransaction,
  type ProviderRef,
  type SubscriptionRecord,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { ensureCatalog } from '../catalog/apply.ts';
import { priceTerms } from '../catalog/catalog.ts';
import { grantCredits } from '../credits/ledger.ts';
import { localDate, PERIOD_SLACK_MS } from '../months.ts';
import { addNotice } from '../notices.ts';
import { selectRedemption, useCode } from '../promos/codes.ts';
import { covers } from '../promos/terms.ts';
import type { LimitsSnapshot } from '../service.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import type { OpenProvider, PaymentDeps } from './deps.ts';
import { settleDispute } from './disputes.ts';
import { copyCharge, type InvoiceKind, type InvoiceRow } from './invoices.ts';
import { packName, priceName } from './items.ts';
import { changeOrder, isOnPage, type OrderRow, selectOrder } from './orders.ts';
import { settleRefund } from './refunds.ts';
import {
  changeAccount,
  changeSubscription,
  chargeOf,
  discountAfter,
  discountOn,
  finishSubscription,
  goOnPaid,
  liveSubscription,
  NEW_TERMS,
  nextTerms,
  type SubscriptionRow,
  sendTermsSoon,
  settleMonth,
  startPaidMonth,
  subscriptionAt,
  subscriptionById,
} from './subscriptions.ts';
import { topUpPaid, topUpRefused } from './top-ups.ts';

const DAY_MS = 86_400_000;

/** `ignored`: about nothing we sold here. `review`: an operator has to look at it. */
export type Outcome = 'done' | 'ignored' | 'review';

/** Reads the record at the provider and settles what it says. Throws the provider's failure. */
export async function lookAt(deps: PaymentDeps, provider: OpenProvider, ref: ProviderRef): Promise<Outcome> {
  const record = await provider.read(ref);
  switch (record?.kind) {
    case 'checkout':
      return settleCheckout(deps, provider, record);
    case 'charge':
      return settleCharge(deps, provider, record);
    case 'subscription':
      return settleSubscription(deps, provider, record);
    case 'refund':
      return settleRefund(deps, provider, record);
    case 'dispute':
      return settleDispute(deps, provider, record);
    default:
      return 'ignored';
  }
}

// An order's page ------------------------------------------------------------------------------------

/** The order the provider names, across organizations; null for one of another server on the same keys. */
async function namedOrder(
  deps: PaymentDeps,
  provider: OpenProvider,
  record: { orderId: string | null; orgId: OrgId | null },
): Promise<OrderRow | null> {
  const { orderId } = record;
  if (orderId === null) return null;
  const row = await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.orders')
        .selectAll()
        .where('id', '=', orderId)
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .executeTakeFirst(),
    ),
  );
  return row === undefined || (record.orgId !== null && record.orgId !== row.org_id) ? null : row;
}

async function settleCheckout(deps: PaymentDeps, provider: OpenProvider, record: CheckoutRecord): Promise<Outcome> {
  const order = await namedOrder(deps, provider, record);
  if (order === null) return 'ignored';
  if (record.status === 'open') return 'done';
  if (record.status === 'expired') {
    await withOrg(deps.db, order.org_id, (tx) =>
      scoped(tx, (db) =>
        db
          .updateTable('billing.orders')
          .set({ status: 'expired', next_look_at: null })
          .where('org_id', '=', order.org_id)
          .where('id', '=', order.id)
          .where('status', '=', 'open')
          .execute(),
      ),
    );
    return 'done';
  }
  const charge = record.chargeId === null ? null : await provider.read({ kind: 'charge', id: record.chargeId });
  const subscription =
    record.subscriptionId === null ? null : await provider.read({ kind: 'subscription', id: record.subscriptionId });
  return settleOrder(deps, provider, order, {
    charge: charge?.kind === 'charge' ? charge : null,
    subscription: subscription?.kind === 'subscription' ? subscription : null,
  });
}

// A charge -------------------------------------------------------------------------------------------

export async function settleCharge(deps: PaymentDeps, provider: OpenProvider, charge: ChargeRecord): Promise<Outcome> {
  if (charge.orderId !== null) {
    const order = await namedOrder(deps, provider, charge);
    if (order === null) return 'ignored';
    if (charge.status !== 'paid') return isOnPage(order) ? 'done' : settleUnpaidOrder(deps, provider, order, charge);
    const subscription =
      charge.subscriptionId === null ? null : await provider.read({ kind: 'subscription', id: charge.subscriptionId });
    return settleOrder(deps, provider, order, {
      charge,
      subscription: subscription?.kind === 'subscription' ? subscription : null,
    });
  }
  if (charge.subscriptionId === null) return 'ignored';
  const row = await subscriptionAt(deps.db, provider, charge.subscriptionId);
  if (row !== null) return settleRenewal(deps, provider, row, charge);
  const record = await provider.read({ kind: 'subscription', id: charge.subscriptionId });
  return record?.kind === 'subscription' ? settleSubscription(deps, provider, record) : 'ignored';
}

/** A subscription we don't have yet: the news of its first payment may come after this. */
async function startOf(deps: PaymentDeps, provider: OpenProvider, record: SubscriptionRecord): Promise<Outcome> {
  const order = await namedOrder(deps, provider, record);
  if (order === null || order.status === 'paid' || order.checkout_id === null) return 'ignored';
  return lookAt(deps, provider, { kind: 'checkout', id: order.checkout_id });
}

async function settleSubscription(
  deps: PaymentDeps,
  provider: OpenProvider,
  record: SubscriptionRecord,
): Promise<Outcome> {
  let row = await subscriptionAt(deps.db, provider, record.id);
  if (row === null) {
    const outcome = await startOf(deps, provider, record);
    row = await subscriptionAt(deps.db, provider, record.id);
    if (row === null) return outcome;
  }
  if (record.status === 'ended') {
    // What it charged last comes first: a period that was paid stays paid.
    if (record.lastChargeId !== null) await lookAt(deps, provider, { kind: 'charge', id: record.lastChargeId });
    await withOrg(deps.db, row.org_id, (tx) => finishSubscription(deps, tx, row.id, 'provider'));
    return 'done';
  }
  if (record.lastChargeId === null || row.status === 'ended') return 'done';
  return lookAt(deps, provider, { kind: 'charge', id: record.lastChargeId });
}

// A paid order -----------------------------------------------------------------------------------------

interface Payment {
  /** Null when nothing was due. */
  charge: ChargeRecord | null;
  subscription: SubscriptionRecord | null;
}

/** What the money doesn't fit; null when the order may be carried out. */
function mismatch(order: OrderRow, { charge, subscription }: Payment): string | null {
  if (charge !== null && charge.status !== 'paid') return 'not_paid';
  if (charge?.orgId != null && charge.orgId !== order.org_id) return 'another_organization';
  const paid = charge?.amount ?? { amountMinor: 0, currency: order.currency };
  if (paid.currency !== order.currency || paid.amountMinor !== Number(order.amount_minor)) return 'another_amount';
  if (order.kind === 'plan' && subscription === null) return 'no_subscription';
  return null;
}

/** Carries out a paid order, once. */
async function settleOrder(
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  payment: Payment,
): Promise<Outcome> {
  // A plan names a version of a price in the database, which a new release copies there from its file.
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  const orgId = order.org_id;
  const done = await withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const now = before.now;
    const row = await scoped(tx, (db) => selectOrder(db, orgId, order.id));
    if (row === undefined) throw new Error(`the order ${order.id} is gone`);
    // An order an operator resolved stays resolved.
    if (row.status === 'paid' || row.status === 'review' || row.resolution !== null) {
      if (payment.charge !== null) {
        await scoped(tx, (db) => copyOrderCharge(db, deps, provider, row, payment.charge as ChargeRecord, now));
      }
      return { outcome: row.status === 'review' ? ('review' as const) : ('done' as const), subscriptionId: null };
    }
    const problem = mismatch(row, payment) ?? (await scoped(tx, (db) => conflictOf(db, before, row)));
    const { invoice, newlyPaid } = await scoped(tx, async (db) =>
      payment.charge === null
        ? { invoice: null, newlyPaid: false }
        : copyOrderCharge(db, deps, provider, row, payment.charge, now),
    );
    const chargeId = payment.charge?.id ?? null;
    if (problem !== null) {
      await scoped(tx, (db) =>
        changeOrder(db, row, { status: 'review', reason: problem, charge_id: chargeId, next_look_at: null }),
      );
      deps.logger.error('a payment needs an operator', {
        alert: 'billing',
        org_id: orgId,
        order_id: row.id,
        reason: problem,
      });
      return { outcome: 'review' as const, subscriptionId: null };
    }
    const subscriptionId = await carryOut(deps, tx, before, row, payment, provider);
    await scoped(tx, async (db) => {
      await changeOrder(db, row, {
        status: 'paid',
        reason: null,
        completed_at: now,
        next_look_at: null,
        charge_id: chargeId,
        subscription_id: subscriptionId,
      });
      if (invoice !== null && subscriptionId !== null && invoice.subscription_id === null) {
        await db
          .updateTable('billing.invoices')
          .set({ subscription_id: subscriptionId })
          .where('org_id', '=', orgId)
          .where('id', '=', invoice.id)
          .execute();
      }
    });
    if (invoice !== null && newlyPaid) await tellPaid(deps, tx, invoice);
    deps.logger.info('an order was paid', { org_id: orgId, order_id: row.id, kind: row.kind, item: row.item_id });
    return { outcome: 'done' as const, subscriptionId };
  });
  if (done.subscriptionId !== null) await sendTermsSoon(deps, orgId, done.subscriptionId);
  return done.outcome;
}

/** Why the account can't have what was paid for any more. */
async function conflictOf(
  db: BillingTransaction,
  { account }: LimitsSnapshot,
  order: OrderRow,
): Promise<string | null> {
  const org = await db
    .selectFrom('core.orgs')
    .select('kit_status')
    .where('id', '=', order.org_id)
    .executeTakeFirstOrThrow();
  if (org.kit_status === 'deleted') return 'organization_deleted';
  if (order.kind === 'plan') {
    if (account.state === 'managed') return 'managed';
    if ((await liveSubscription(db, order.org_id)) !== undefined) return 'second_subscription';
  }
  if (order.kind === 'upgrade') {
    const row = await liveSubscription(db, order.org_id);
    if (row === undefined || row.id !== order.subscription_id) return 'subscription_ended';
    if (row.price_id !== order.from_price_id) return 'changed_meanwhile';
  }
  return null;
}

async function copyOrderCharge(
  db: BillingTransaction,
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  charge: ChargeRecord,
  now: Date,
): Promise<{ invoice: InvoiceRow; newlyPaid: boolean }> {
  return copyCharge(db, charge, {
    orgId: order.org_id,
    provider,
    kind: order.kind as InvoiceKind,
    description: await orderDescription(db, deps, order),
    orderId: order.id,
    subscriptionId: order.subscription_id,
    now,
  });
}

/** What the order's receipt says, such as `Pro, each month` or `Pro instead of Starter`. */
export async function orderDescription(
  db: BillingTransaction,
  { limits }: Pick<PaymentDeps, 'limits'>,
  order: Pick<OrderRow, 'kind' | 'item_id' | 'from_price_id'>,
): Promise<string> {
  const { catalog } = limits;
  if (order.kind === 'pack' || order.kind === 'top_up') {
    const pack = catalog.packs.find((one) => one.id === order.item_id);
    return pack === undefined ? 'AI credits' : packName(pack);
  }
  const price = await priceTerms(db, catalog, order.item_id);
  if (order.kind === 'upgrade' && order.from_price_id !== null) {
    const from = await priceTerms(db, catalog, order.from_price_id);
    return `${await priceName(db, catalog, price)} instead of ${await priceName(db, catalog, from)}`;
  }
  return `${await priceName(db, catalog, price)}, each ${price.period}`;
}

/** Gives what was bought. Answers the subscription it is about, if any. */
async function carryOut(
  deps: PaymentDeps,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  order: OrderRow,
  { subscription }: Payment,
  provider: OpenProvider,
): Promise<string | null> {
  const { limits } = deps;
  const orgId = tx.orgId;
  const { now } = before;
  if (order.kind === 'pack' || order.kind === 'top_up') {
    await scoped(tx, async (db) => {
      const pack = await db
        .selectFrom('billing.packs')
        .select('credits_milli')
        .where('id', '=', order.item_id)
        .executeTakeFirstOrThrow();
      await grantCredits(db, {
        orgId,
        kind: 'pack',
        milli: Number(pack.credits_milli),
        startsAt: now,
        expiresAt: null,
        sourceKey: `order:${order.id}`,
        now,
      });
      if (order.kind === 'top_up') await topUpPaid(db, orgId);
    });
    return null;
  }
  if (order.kind === 'plan') {
    if (subscription === null) throw new Error('unreachable: a plan was sold with a subscription');
    const { period } = subscription;
    const id = newPrefixedId('bsub', now.getTime());
    await scoped(tx, async (db) => {
      const promoId = order.promo_redemption_id;
      const promo = promoId === null ? null : await selectRedemption(db, orgId, promoId);
      if (promo !== null) await useCode(db, orgId, promo.id, { now, orderId: order.id });
      await db
        .insertInto('billing.subscriptions')
        .values({
          id,
          org_id: orgId,
          provider: provider.id,
          mode: provider.mode,
          provider_subscription_id: subscription.id,
          status: 'active',
          price_id: order.item_id,
          ...discountAfter(promoId, promo?.payments ?? null),
          period_start: period.start,
          period_end: period.end,
          next_look_at: new Date(period.end.getTime() + BILLING_PAYMENTS.RENEWAL_LOOK_MS),
        })
        .execute();
      const price = await priceTerms(db, limits.catalog, order.item_id);
      await startPaidMonth(db, before, orgId, { price, period });
    });
    await settleMonth(limits, tx, before, 'plan_started');
    return id;
  }
  if (order.kind === 'upgrade') {
    const id = await scoped(tx, async (db) => {
      const row = await liveSubscription(db, orgId);
      if (row === undefined) throw new Error('unreachable: checked under the same lock');
      const price = await priceTerms(db, limits.catalog, order.item_id);
      const promo = await discountOn(db, row);
      await changeSubscription(db, row, {
        // The discount ends with the tier it was for.
        ...(promo !== null && !covers(promo, price) ? discountAfter(null, null) : {}),
        price_id: order.item_id,
        next_price_id: order.then_price_id,
        cancel_at_end: false,
        ...NEW_TERMS,
      });
      await goOnPaid(db, before, orgId, { price, until: row.period_end, canceled: false });
      return row.id;
    });
    await settleMonth(limits, tx, before, 'plan_changed');
    return id;
  }
  throw new Error(`nothing sells ${order.kind} yet`);
}

/** A charge to the card on file that isn't paid: refused, waiting for its holder, or given up. */
async function settleUnpaidOrder(
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  charge: ChargeRecord,
): Promise<Outcome> {
  await withOrg(deps.db, order.org_id, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
    await scoped(tx, async (db) => {
      const row = await selectOrder(db, order.org_id, order.id);
      if (row === undefined || row.status === 'paid' || row.status === 'review') return;
      const { invoice } = await copyOrderCharge(db, deps, provider, row, charge, now);
      if (invoice.status === 'paid') return;
      if (charge.status === 'void') {
        await changeOrder(db, row, {
          status: 'canceled',
          reason: row.reason ?? 'given_up',
          charge_id: charge.id,
          next_look_at: null,
        });
      } else if (charge.status === 'failed' && row.status === 'open') {
        // An upgrade can be paid by hand for a day. Nobody waits for a top-up: it is given up at once.
        const isTopUp = row.kind === 'top_up';
        if (isTopUp) await topUpRefused(db, order.org_id, now);
        const expiresAt = isTopUp ? now : new Date(now.getTime() + BILLING_PAYMENTS.UPGRADE_OPEN_MS);
        await changeOrder(db, row, {
          status: 'failed',
          reason: charge.failure ?? 'card',
          charge_id: charge.id,
          expires_at: expiresAt,
          next_look_at: expiresAt,
        });
      }
    });
  });
  return 'done';
}

async function tellPaid(deps: PaymentDeps, tx: OrgTransaction, invoice: InvoiceRow): Promise<void> {
  const { currency } = invoice;
  const data = {
    invoice_id: invoice.id,
    amount: moneyToJson({ amountMinor: Number(invoice.amount_minor), currency }),
    tax: moneyToJson({ amountMinor: Number(invoice.tax_minor), currency }),
  };
  await scoped(tx, () => deps.events.emit(tx, { type: 'billing.invoice_paid', data }));
}

// A renewal --------------------------------------------------------------------------------------------

/**
 * Whether the charge pays for the period after the paid one. A provider also makes charges of nothing
 * when a subscription changes, and an older one may be read again: those move no period.
 */
function paysNext(row: SubscriptionRow, charge: ChargeRecord): boolean {
  const { period } = charge;
  if (period === null) return false;
  const end = row.period_end.getTime();
  return period.start.getTime() >= end - PERIOD_SLACK_MS && period.end.getTime() > end + PERIOD_SLACK_MS;
}

type RenewalStep = { outcome: Outcome; next: 'nothing' | 'collect' | 'give_up' | 'send_terms' };

async function settleRenewal(
  deps: PaymentDeps,
  provider: OpenProvider,
  found: SubscriptionRow,
  charge: ChargeRecord,
): Promise<Outcome> {
  const orgId = found.org_id;
  const step = await withOrg(deps.db, orgId, async (tx): Promise<RenewalStep> => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const row = await scoped(tx, (db) => subscriptionById(db, orgId, found.id));
    if (row === undefined) throw new Error(`the subscription ${found.id} is gone`);
    if (charge.amount.amountMinor === 0 && !paysNext(row, charge)) return { outcome: 'done', next: 'nothing' };
    const { invoice, newlyPaid } = await scoped(tx, async (db) => {
      const price = await priceTerms(db, deps.limits.catalog, nextTerms(row).priceId);
      return copyCharge(db, charge, {
        orgId,
        provider,
        kind: 'renewal',
        description: `${await priceName(db, deps.limits.catalog, price)}, each ${price.period}`,
        orderId: null,
        subscriptionId: row.id,
        now: before.now,
      });
    });
    // An older read of a charge that is paid by now says nothing new.
    if (invoice.status === 'paid' && charge.status !== 'paid') return { outcome: 'done', next: 'nothing' };
    if (invoice.status === 'paid' && newlyPaid) await tellPaid(deps, tx, invoice);
    if (row.status === 'ended') {
      if (charge.status === 'paid') return paidAfterEnd(deps, row, newlyPaid);
      return { outcome: 'done', next: charge.status === 'void' ? 'nothing' : 'give_up' };
    }
    if (!paysNext(row, charge)) return { outcome: 'done', next: 'nothing' };
    switch (charge.status) {
      case 'paid':
        return renewalPaid(deps, tx, before, row, charge);
      case 'waiting':
        return { outcome: 'done', next: row.cancel_at_end || row.paused_at !== null ? 'give_up' : 'collect' };
      case 'failed':
        if (row.cancel_at_end || row.paused_at !== null) return { outcome: 'done', next: 'give_up' };
        await renewalFailed(deps, tx, before, row);
        return { outcome: 'done', next: 'nothing' };
      case 'void':
        return { outcome: 'done', next: 'nothing' };
    }
  });
  switch (step.next) {
    case 'collect': {
      // Now rather than when the provider would have tried, about an hour after it announced it.
      const tried = (await provider.renewals?.collect(charge.id)) ?? charge;
      return tried.status === 'waiting' ? step.outcome : settleRenewal(deps, provider, found, tried);
    }
    case 'give_up':
      return settleRenewal(deps, provider, found, await provider.giveUp(charge.id));
    case 'send_terms':
      await sendTermsSoon(deps, orgId, found.id);
      return step.outcome;
    case 'nothing':
      return step.outcome;
  }
}

function paidAfterEnd(deps: PaymentDeps, row: SubscriptionRow, newlyPaid: boolean): RenewalStep {
  if (!newlyPaid) return { outcome: 'done', next: 'nothing' };
  deps.logger.error('a payment needs an operator', {
    alert: 'billing',
    org_id: row.org_id,
    subscription_id: row.id,
    reason: 'paid_after_end',
  });
  return { outcome: 'review', next: 'nothing' };
}

async function renewalPaid(
  deps: PaymentDeps,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  row: SubscriptionRow,
  charge: ChargeRecord,
): Promise<RenewalStep> {
  const { period } = charge;
  if (period === null) throw new Error('unreachable: it pays for a period');
  const { catalog } = deps.limits;
  await scoped(tx, async (db) => {
    const wanted = nextTerms(row);
    const same = { priceId: row.price_id, extraNumbers: row.extra_numbers };
    const paid = charge.amount.amountMinor;
    const next = await chargeOf(db, catalog, row, wanted);
    const usual = await chargeOf(db, catalog, row, same);
    const expected = next.amount.amountMinor;
    // The provider may have renewed before it heard of a change: then the change waits one more period.
    const older = paid !== expected && row.terms_sent < row.terms_version && paid === usual.amount.amountMinor;
    if (paid !== expected && !older) {
      deps.logger.warn('a renewal charged another amount than ours', {
        org_id: row.org_id,
        subscription_id: row.id,
        paid_minor: paid,
        expected_minor: expected,
      });
    }
    const now = older ? same : wanted;
    const { discount } = older ? usual : next;
    const left = discountAfter(discount?.id ?? null, row.discount_payments);
    await changeSubscription(db, row, {
      status: 'active',
      ...left,
      // The provider may count the discount's months another way: it hears again what is left, or that it is over.
      ...(row.promo_redemption_id === null ? {} : NEW_TERMS),
      price_id: now.priceId,
      extra_numbers: now.extraNumbers,
      ...(older ? {} : { next_price_id: null, next_extra_numbers: null }),
      period_start: period.start,
      period_end: period.end,
      late_since: null,
      next_look_at: new Date(period.end.getTime() + BILLING_PAYMENTS.RENEWAL_LOOK_MS),
    });
    if (before.account.state === 'managed') return;
    const price = await priceTerms(db, catalog, now.priceId);
    await goOnPaid(db, before, row.org_id, { price, until: period.end, canceled: row.cancel_at_end });
  });
  if (before.account.state !== 'managed') await settleMonth(deps.limits, tx, before, 'plan_renewed');
  return { outcome: 'done', next: 'send_terms' };
}

/** The first refusal of a renewal: the tier goes on for a week, outbound pauses, and an email goes out. */
async function renewalFailed(
  deps: PaymentDeps,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  row: SubscriptionRow,
): Promise<void> {
  if (row.status === 'late') return;
  const { account, now, timeZone } = before;
  const graceEndsAt = new Date(now.getTime() + BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS);
  const pastDue = account.state === 'active';
  await scoped(tx, async (db) => {
    await changeSubscription(db, row, {
      status: 'late',
      late_since: now,
      next_look_at: new Date(now.getTime() + DAY_MS),
    });
    if (!pastDue) return;
    await changeAccount(db, row.org_id, { state: 'past_due', past_due_since: now });
    const price = await priceTerms(db, deps.limits.catalog, row.price_id);
    await addNotice(db, {
      orgId: row.org_id,
      kind: 'payment_failed',
      key: `late:${now.toISOString()}:failed`,
      data: { plan: await priceName(db, deps.limits.catalog, price), until: localDate(graceEndsAt, timeZone) },
      now,
    });
    await deps.events.emit(tx, { type: 'billing.past_due', data: { grace_ends_at: graceEndsAt.toISOString() } });
  });
  if (pastDue) await settleMonth(deps.limits, tx, before, 'payment_late');
}
