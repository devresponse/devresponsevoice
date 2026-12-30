// The credits a payment brought, and holding them back while its money is disputed or on its way back.

import type { OrgId } from '@devresponse/voice-contracts';
import { type Selectable, sql } from 'kysely';
import { PERIOD_SLACK_MS } from '../months.ts';
import type { BillingDatabase, BillingTransaction } from '../tables.ts';
import type { InvoiceRow } from './invoices.ts';

export type DisputeRow = Selectable<BillingDatabase['billing.disputes']>;
export type DisputeStatus = 'open' | 'won' | 'lost';
type LotRow = Selectable<BillingDatabase['billing.credit_lots']>;

/** The newest dispute about the invoice's payment. */
export function disputeOf(
  db: BillingTransaction,
  invoice: Pick<InvoiceRow, 'org_id' | 'id'>,
): Promise<DisputeRow | undefined> {
  return db
    .selectFrom('billing.disputes')
    .selectAll()
    .where('org_id', '=', invoice.org_id)
    .where('invoice_id', '=', invoice.id)
    .orderBy('opened_at', 'desc')
    .limit(1)
    .executeTakeFirst();
}

/** The credits the invoice paid for: a pack's, the months' of its period, or what an upgrade added. */
export async function lotsOf(db: BillingTransaction, invoice: InvoiceRow): Promise<LotRow[]> {
  const lots = db.selectFrom('billing.credit_lots').selectAll().where('org_id', '=', invoice.org_id);
  switch (invoice.kind) {
    case 'pack':
    case 'top_up': {
      if (invoice.order_id === null) return [];
      const order = await db
        .selectFrom('billing.orders')
        .select('charge_id')
        .where('org_id', '=', invoice.org_id)
        .where('id', '=', invoice.order_id)
        .executeTakeFirst();
      // An order paid twice brought its credits once: they belong to the first payment.
      if (order?.charge_id !== invoice.charge_id) return [];
      return lots.where('source_key', '=', `order:${invoice.order_id}`).execute();
    }
    case 'plan':
    case 'renewal': {
      if (invoice.period_start === null || invoice.period_end === null) return [];
      return lots
        .where('kind', '=', 'plan')
        .where('starts_at', '>=', new Date(invoice.period_start.getTime() - PERIOD_SLACK_MS))
        .where('starts_at', '<', new Date(invoice.period_end.getTime() - PERIOD_SLACK_MS))
        .execute();
    }
    case 'upgrade': {
      if (invoice.order_id === null) return [];
      const order = await db
        .selectFrom('billing.orders')
        .select('completed_at')
        .where('org_id', '=', invoice.org_id)
        .where('id', '=', invoice.order_id)
        .executeTakeFirst();
      if (order?.completed_at == null) return [];
      // The difference in credits came right after the order was paid, in a lot of its own.
      return lots
        .where('kind', '=', 'plan')
        .where('created_at', '>=', order.completed_at)
        .orderBy('created_at')
        .limit(1)
        .execute();
    }
    default:
      return [];
  }
}

export const idsOf = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map((row) => row.id);

/** Freezes lots from `at`, or frees them with null. A frozen lot keeps its credits, and nothing uses them. */
export async function freezeLots(
  db: BillingTransaction,
  lotIds: readonly string[],
  orgId: OrgId,
  at: Date | null,
): Promise<void> {
  if (lotIds.length === 0) return;
  await db
    .updateTable('billing.credit_lots')
    .set({ frozen_at: at === null ? null : sql<Date>`coalesce(frozen_at, ${at}::timestamptz)` })
    .where('org_id', '=', orgId)
    .where('id', 'in', [...lotIds])
    .execute();
}

/** Whether the payment for the month that starts at `cycleStart` is disputed now, so its credits wait. */
export async function monthIsDisputed(db: BillingTransaction, orgId: OrgId, cycleStart: Date): Promise<boolean> {
  const row = await db
    .selectFrom('billing.disputes as d')
    .innerJoin('billing.invoices as i', 'i.id', 'd.invoice_id')
    .select('d.id')
    .where('d.org_id', '=', orgId)
    .where('d.status', '=', 'open')
    .where('i.kind', 'in', ['plan', 'renewal'])
    .where(sql<boolean>`i.period_end > ${new Date(cycleStart.getTime() + PERIOD_SLACK_MS)}`)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}
