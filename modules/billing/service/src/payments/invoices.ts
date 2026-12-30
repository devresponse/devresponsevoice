// Our copy of each charge at a provider (billing.invoices): what the organization's list of invoices
// shows, and what refunds and disputes name a payment by.

import type { ChargeRecord, OrgTransaction } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type Selectable, sql } from 'kysely';
import { type BillingDatabase, type BillingTransaction, scoped } from '../tables.ts';
import type { OpenProvider } from './deps.ts';
import type { DisputeStatus } from './paid-credits.ts';

export type InvoiceRow = Selectable<BillingDatabase['billing.invoices']>;
export type InvoiceKind = 'plan' | 'upgrade' | 'pack' | 'top_up' | 'extra_number' | 'renewal';

const STATUS = { draft: 'open', waiting: 'open', failed: 'open', paid: 'paid', void: 'void' } as const;

export interface InvoiceOf {
  orgId: string;
  provider: Pick<OpenProvider, 'id' | 'mode'>;
  kind: InvoiceKind;
  description: string;
  orderId: string | null;
  subscriptionId: string | null;
  now: Date;
}

/**
 * Writes the charge down, or what changed on it. Answers the row, and whether this is the first news that
 * it is paid. A paid one stays paid: a record read a moment earlier may come after it. A refused charge
 * that nobody can pay any more is no invoice: null.
 */
export async function copyCharge(
  db: BillingTransaction,
  charge: ChargeRecord,
  of: InvoiceOf,
): Promise<{ invoice: InvoiceRow | null; newlyPaid: boolean }> {
  const { provider } = of;
  const before = await db
    .selectFrom('billing.invoices')
    .selectAll()
    .where('org_id', '=', of.orgId)
    .where('provider', '=', provider.id)
    .where('mode', '=', provider.mode)
    .where('charge_id', '=', charge.id)
    .executeTakeFirst();
  const status = STATUS[charge.status];
  const paid = status === 'paid';
  const copied = {
    payment_id: charge.paymentId,
    number: charge.number,
    receipt_url: charge.receiptUrl,
    pay_url: status === 'open' ? charge.payUrl : null,
    amount_minor: charge.amount.amountMinor,
    tax_minor: charge.tax.amountMinor,
    status,
    paid_at: paid ? (charge.paidAt ?? of.now) : null,
  };
  if (before === undefined) {
    const isOver = (charge.status === 'failed' || charge.status === 'void') && charge.payUrl === null;
    if (isOver) return { invoice: null, newlyPaid: false };
    const invoice = await db
      .insertInto('billing.invoices')
      .values({
        id: newPrefixedId('inv', of.now.getTime()),
        org_id: of.orgId,
        provider: provider.id,
        mode: provider.mode,
        charge_id: charge.id,
        order_id: of.orderId,
        subscription_id: of.subscriptionId,
        kind: of.kind,
        description: of.description,
        currency: charge.amount.currency,
        period_start: charge.period?.start ?? null,
        period_end: charge.period?.end ?? null,
        issued_at: charge.createdAt,
        ...copied,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { invoice, newlyPaid: paid };
  }
  if (before.status === 'paid' && !paid) return { invoice: before, newlyPaid: false };
  const invoice = await db
    .updateTable('billing.invoices')
    .set({
      ...copied,
      // A refund's news keeps what went back below what was paid.
      ...(before.subscription_id === null && of.subscriptionId !== null ? { subscription_id: of.subscriptionId } : {}),
    })
    .where('org_id', '=', of.orgId)
    .where('id', '=', before.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return { invoice, newlyPaid: paid && before.status !== 'paid' };
}

export function invoiceView(row: InvoiceRow, dispute: DisputeStatus | null) {
  const { currency } = row;
  const money = (amount: string) => ({ amount_minor: Number(amount), currency });
  return {
    id: row.id,
    number: row.number,
    kind: row.kind as InvoiceKind,
    description: row.description,
    amount: money(row.amount_minor),
    tax: money(row.tax_minor),
    refunded: money(row.refunded_minor),
    status: row.status as 'open' | 'paid' | 'void',
    dispute,
    pay_url: row.pay_url,
    url: row.receipt_url,
    issued_at: row.issued_at.toISOString(),
    paid_at: row.paid_at?.toISOString() ?? null,
  };
}

const newestDispute = sql<DisputeStatus | null>`(
  select d.status from billing.disputes d
  where d.org_id = billing.invoices.org_id and d.invoice_id = billing.invoices.id
  order by d.opened_at desc limit 1)`.as('dispute');

/** The organization's invoices, newest first. */
export async function invoicesPage(
  tx: OrgTransaction,
  options: { limit: number; after?: { at: string; id: string } | undefined },
) {
  const rows = await scoped(tx, (db) => {
    let query = db
      .selectFrom('billing.invoices')
      .selectAll()
      .select([sql<string>`issued_at::text`.as('placed_at'), newestDispute])
      .where('org_id', '=', tx.orgId)
      .orderBy('issued_at', 'desc')
      .orderBy('id', 'desc')
      .limit(options.limit + 1);
    if (options.after !== undefined) {
      const { at, id } = options.after;
      query = query.where(sql<boolean>`(issued_at, id) < (${at}::timestamptz, ${id})`);
    }
    return query.execute();
  });
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ placed_at: _, dispute, ...row }) => invoiceView(row, dispute)),
    next: rows.length > options.limit && last !== undefined ? { at: last.placed_at, id: last.id } : null,
  };
}

/** The oldest invoice of a subscription that isn't paid: where a late payment is made by hand. */
export function openInvoice(db: BillingTransaction, orgId: string, subscriptionId: string) {
  return db
    .selectFrom('billing.invoices')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('subscription_id', '=', subscriptionId)
    .where('kind', '=', 'renewal')
    .where('status', '=', 'open')
    .orderBy('issued_at')
    .limit(1)
    .executeTakeFirst();
}
