// A payment its cardholder disputes at the bank (docs/design/billing-design.md, section 5). While the
// bank decides, the unused credits it paid for are frozen. Won, they are free again. Lost, they go, and so
// does what the payment bought for the running period: a plan ends, an upgrade goes back to the tier
// before it, and extra numbers go. An operator answers the bank at the provider: we only hear of it.

import type { DisputeRecord, OrgTransaction } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { priceTerms } from '../catalog/catalog.ts';
import { closeLot } from '../credits/ledger.ts';
import type { LimitsSnapshot } from '../service.ts';
import { scoped } from '../tables.ts';
import type { OpenProvider, PaymentDeps } from './deps.ts';
import type { InvoiceRow } from './invoices.ts';
import { selectOrder } from './orders.ts';
import { freezeLots, idsOf, lotsOf } from './paid-credits.ts';
import {
  changeAccount,
  changeSubscription,
  endSubscription,
  liveSubscription,
  NEW_TERMS,
  sendTermsSoon,
  settleMonth,
} from './subscriptions.ts';
import { topUpTakenBack } from './top-ups.ts';

/** Copies what the bank says so far, and freezes, frees or takes the credits. */
export async function settleDispute(
  deps: PaymentDeps,
  provider: OpenProvider,
  record: DisputeRecord,
): Promise<'done' | 'ignored'> {
  const { paymentId } = record;
  if (paymentId === null) return 'ignored';
  const found = await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.invoices')
        .selectAll()
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('payment_id', '=', paymentId)
        .executeTakeFirst(),
    ),
  );
  if (found === undefined) return 'ignored';
  const orgId = found.org_id;
  let undone: string | null = null;
  const isNews = await withOrg(deps.db, orgId, async (tx) => {
    const snapshot = await deps.limits.snapshot(tx, { lock: true });
    const { now } = snapshot;
    // Before the credits are closed below: the month's go down first by what the upgrade added.
    const undo = async () => {
      undone = await undoPart(deps, tx, snapshot, found);
    };
    return scoped(tx, async (db) => {
      const before = await db
        .selectFrom('billing.disputes')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('provider_dispute_id', '=', record.id)
        .executeTakeFirst();
      if (before !== undefined && (before.status === record.status || record.status === 'open')) return false;
      const { status } = record;
      const decidedAt = status === 'open' ? null : now;
      if (before === undefined) {
        await db
          .insertInto('billing.disputes')
          .values({
            id: newPrefixedId('dispute', now.getTime()),
            org_id: orgId,
            invoice_id: found.id,
            provider: provider.id,
            mode: provider.mode,
            provider_dispute_id: record.id,
            currency: record.total.currency,
            total_minor: record.total.amountMinor,
            status,
            opened_at: record.createdAt,
            decided_at: decidedAt,
          })
          .execute();
      } else {
        await db
          .updateTable('billing.disputes')
          .set({ status, decided_at: decidedAt })
          .where('org_id', '=', orgId)
          .where('id', '=', before.id)
          .execute();
      }
      if (status === 'lost') {
        await undo();
        await topUpTakenBack(db, orgId, now);
      }
      const lots = await lotsOf(db, found);
      if (status === 'open') await freezeLots(db, idsOf(lots), orgId, now);
      else if (status === 'won') await freezeLots(db, idsOf(lots), orgId, null);
      else for (const lot of lots) await closeLot(db, { orgId, lotId: lot.id, reason: 'refund', now });
      return true;
    });
  });
  if (isNews) {
    const about = { org_id: orgId, invoice_id: found.id, dispute_id: record.id, status: record.status };
    if (record.status === 'won') deps.logger.info('a disputed payment stays ours', about);
    else deps.logger.error('a payment is disputed', { alert: 'billing', ...about });
  }
  if (undone !== null) await sendTermsSoon(deps, orgId, undone);
  if (record.status === 'lost' && found.subscription_id !== null) {
    // Also when this ran before and stopped here: a plan that has ended stays as it is.
    const row = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => liveSubscription(db, orgId)));
    const paidForNow = found.period_end !== null && found.period_end > deps.now();
    if (row !== undefined && row.id === found.subscription_id && paidForNow) {
      await endSubscription(deps, row, { reason: 'disputed', refund: null, by: null });
    }
  }
  return 'done';
}

/**
 * Takes back what a payment in the middle of the running period bought, once: the tier goes back to the one
 * before the upgrade, or the extra numbers go. The rest of the plan was paid by other payments and stays.
 * Answers the subscription whose provider has to hear of it, if any. An upgrade that another change has
 * followed since stays, for the operator who is told of the dispute.
 */
async function undoPart(
  deps: PaymentDeps,
  tx: OrgTransaction,
  before: LimitsSnapshot,
  invoice: InvoiceRow,
): Promise<string | null> {
  const { kind, order_id: orderId, paid_at: paidAt } = invoice;
  if ((kind !== 'upgrade' && kind !== 'extra_number') || orderId === null || paidAt === null) return null;
  const id = await scoped(tx, async (db) => {
    const order = await selectOrder(db, tx.orgId, orderId);
    const row = await liveSubscription(db, tx.orgId);
    if (order === undefined || row === undefined || row.id !== order.subscription_id) return null;
    if (order.status !== 'paid' || order.charge_id !== invoice.charge_id || order.created_at < row.period_start) {
      return null;
    }
    if (kind === 'extra_number') {
      const extraNumbers = Math.max(0, row.extra_numbers - order.quantity);
      await changeSubscription(db, row, { extra_numbers: extraNumbers, next_extra_numbers: null, ...NEW_TERMS });
      await changeAccount(db, tx.orgId, { extra_numbers: extraNumbers });
      return row.id;
    }
    if (order.from_price_id === null || row.price_id !== order.item_id) return null;
    const { plan } = await priceTerms(db, deps.limits.catalog, order.from_price_id);
    if (plan === null) return null;
    await changeSubscription(db, row, { price_id: order.from_price_id, next_price_id: null, ...NEW_TERMS });
    await changeAccount(db, tx.orgId, {
      plan_key: plan.key,
      plan_version: plan.version,
      price_id: order.from_price_id,
    });
    return row.id;
  });
  if (id !== null) await settleMonth(deps.limits, tx, before, 'plan_changed');
  return id;
}
