// A payment its cardholder disputes at the bank (docs/design/billing-design.md, section 5). While the
// bank decides, the unused credits it paid for are frozen. Won, they are free again. Lost, they go, and a
// plan whose period it paid ends. An operator answers the bank at the provider: we only hear of it.

import type { DisputeRecord } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { closeLot } from '../credits/ledger.ts';
import { scoped } from '../tables.ts';
import type { OpenProvider, PaymentDeps } from './deps.ts';
import { freezeLots, idsOf, lotsOf } from './paid-credits.ts';
import { endSubscription, liveSubscription } from './subscriptions.ts';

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
  const isNews = await withOrg(deps.db, orgId, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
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
  if (record.status === 'lost' && found.subscription_id !== null) {
    // Also when this ran before and stopped here: a plan that has ended stays as it is.
    const row = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => liveSubscription(db, orgId)));
    const paidForNow = found.period_end !== null && found.period_end > deps.now();
    if (row !== undefined && row.id === found.subscription_id && paidForNow) {
      await endSubscription(deps, row, 'disputed');
    }
  }
  return 'done';
}
