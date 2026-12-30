// The operator's side of payments: every organization's orders and invoices, and what to do about a
// payment that didn't fit its order (docs/design/billing-design.md, section 9: "otherwise the payment
// waits for a person").

import { DomainError, type OrgId } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { type BillingTransaction, scoped } from '../tables.ts';
import { askProvider, type PaymentDeps, reachableProvider } from './deps.ts';
import { type InvoiceRow, invoiceView } from './invoices.ts';
import { changeOrder, type OrderRow, type OrderStatus, orderView, selectOrder } from './orders.ts';
import type { DisputeStatus } from './paid-credits.ts';
import { addRefund, leftOf, payBackSoon, type RefundRow, refundView, unusedOffer } from './refunds.ts';
import { endSubscription, liveSubscription, subscriptionAt } from './subscriptions.ts';

/** Where a page went on from: the row's time to the microsecond, as Postgres writes it, and its ID. */
export type PagePosition = { at: string; id: string };

interface PageOptions {
  limit: number;
  after?: PagePosition | undefined;
  orgId?: string | undefined;
}

const nextOf = (rows: ReadonlyArray<{ placed_at: string; id: string }>, limit: number): PagePosition | null => {
  const last = rows[limit - 1];
  return rows.length > limit && last !== undefined ? { at: last.placed_at, id: last.id } : null;
};

// Orders ---------------------------------------------------------------------------------------------

function opsOrderView(row: OrderRow, orgName: string) {
  return {
    ...orderView(row),
    org_id: row.org_id,
    org_name: orgName,
    requested_by: row.requested_by,
    provider: row.provider,
    mode: row.mode as 'test' | 'live',
    reason: row.reason,
    charge_id: row.charge_id,
    resolution: row.resolution as 'refunded' | 'closed' | null,
    resolved_by: row.resolved_by,
    resolved_note: row.resolved_note,
  };
}

export async function ordersPage(
  db: Kysely<VoiceDatabase>,
  options: PageOptions & { status?: OrderStatus | undefined },
) {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) => {
      let query = trx
        .selectFrom('billing.orders as r')
        .innerJoin('core.orgs as o', 'o.id', 'r.org_id')
        .selectAll('r')
        .select(['o.name as org_name', sql<string>`r.created_at::text`.as('placed_at')])
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(options.limit + 1);
      if (options.status !== undefined) query = query.where('r.status', '=', options.status);
      if (options.orgId !== undefined) query = query.where('r.org_id', '=', options.orgId);
      if (options.after !== undefined) {
        const { at, id } = options.after;
        query = query.where(sql<boolean>`(r.created_at, r.id) < (${at}::timestamptz, ${id})`);
      }
      return query.execute();
    }),
  );
  return {
    items: rows.slice(0, options.limit).map(({ org_name, placed_at: _, ...row }) => opsOrderView(row, org_name)),
    next: nextOf(rows, options.limit),
  };
}

/**
 * Settles an order in review. Either way nothing of ours keeps charging for it: a subscription the payment
 * started at the provider, which we never took over, ends there first.
 */
export async function resolveOrder(
  deps: PaymentDeps,
  input: { orderId: string; decision: 'refund' | 'close'; reason: string; by: string },
) {
  const found = await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) => db.selectFrom('billing.orders').selectAll().where('id', '=', input.orderId).executeTakeFirst()),
  );
  if (found === undefined) throw new DomainError('not_found', `There is no order ${input.orderId}.`);
  if (found.status !== 'review') throw notInReview(found);
  await askProvider(deps.logger, () => endStray(deps, found));
  const orgId = found.org_id;
  const { refundId, row, orgName } = await withOrg(deps.db, orgId, async (tx) => {
    const { now, orgName } = await deps.limits.snapshot(tx, { lock: true });
    return scoped(tx, async (db) => {
      const order = await selectOrder(db, orgId, found.id);
      if (order === undefined || order.status !== 'review') throw notInReview(order ?? found);
      const refundId =
        input.decision === 'refund' ? await refundOrder(db, order, { reason: input.reason, by: input.by, now }) : null;
      await changeOrder(db, order, {
        status: 'canceled',
        resolution: input.decision === 'refund' ? 'refunded' : 'closed',
        resolved_by: input.by,
        resolved_note: input.reason,
      });
      const row = await selectOrder(db, orgId, order.id);
      if (row === undefined) throw new Error('unreachable: it was just written');
      return { refundId, row, orgName };
    });
  });
  if (refundId !== null) await payBackSoon(deps, orgId, refundId);
  return opsOrderView(row, orgName);
}

const notInReview = (order: OrderRow) =>
  new DomainError('conflict', `This order doesn't wait for an operator: it is ${order.status}.`);

async function endStray(deps: PaymentDeps, order: OrderRow): Promise<void> {
  if (order.checkout_id === null) return;
  const provider = reachableProvider(deps.adapters, order);
  const page = await provider.read({ kind: 'checkout', id: order.checkout_id });
  if (page?.kind !== 'checkout' || page.subscriptionId === null) return;
  if ((await subscriptionAt(deps.db, provider, page.subscriptionId)) !== null) return;
  await provider.renewals?.end(page.subscriptionId);
}

async function refundOrder(
  db: BillingTransaction,
  order: OrderRow,
  refund: { reason: string; by: string; now: Date },
): Promise<string> {
  const invoice = await db
    .selectFrom('billing.invoices')
    .selectAll()
    .where('org_id', '=', order.org_id)
    .where('order_id', '=', order.id)
    .where('status', '=', 'paid')
    .executeTakeFirst();
  const refunds =
    invoice === undefined
      ? []
      : await db
          .selectFrom('billing.refunds')
          .selectAll()
          .where('org_id', '=', order.org_id)
          .where('invoice_id', '=', invoice.id)
          .execute();
  const amountMinor = invoice === undefined ? 0 : leftOf(invoice, refunds);
  if (invoice === undefined || amountMinor === 0) {
    throw new DomainError('conflict', 'Nothing of this payment is left to pay back. Close the order instead.');
  }
  return addRefund(db, invoice, { ...refund, kind: 'order', amountMinor });
}

// Invoices -------------------------------------------------------------------------------------------

export async function opsInvoicesPage(
  db: Kysely<VoiceDatabase>,
  now: Date,
  options: PageOptions & { dispute?: DisputeStatus | undefined },
) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const newest = trx
        .selectFrom('billing.disputes')
        .distinctOn('invoice_id')
        .select(['invoice_id', 'status as dispute'])
        .orderBy('invoice_id')
        .orderBy('opened_at', 'desc');
      let query = trx
        .selectFrom('billing.invoices as i')
        .innerJoin('core.orgs as o', 'o.id', 'i.org_id')
        .leftJoin(newest.as('d'), 'd.invoice_id', 'i.id')
        .selectAll('i')
        .select(['o.name as org_name', 'd.dispute', sql<string>`i.issued_at::text`.as('placed_at')])
        .orderBy('i.issued_at', 'desc')
        .orderBy('i.id', 'desc')
        .limit(options.limit + 1);
      if (options.dispute !== undefined) query = query.where('d.dispute', '=', options.dispute);
      if (options.orgId !== undefined) query = query.where('i.org_id', '=', options.orgId);
      if (options.after !== undefined) {
        const { at, id } = options.after;
        query = query.where(sql<boolean>`(i.issued_at, i.id) < (${at}::timestamptz, ${id})`);
      }
      const rows = await query.execute();
      const page = rows.slice(0, options.limit);
      const refunds = await refundsFor(trx, page);
      const lots = await packLotsFor(trx, page);
      return {
        items: page.map(({ org_name, dispute, placed_at: _, ...row }) =>
          opsInvoiceView(row, {
            orgName: org_name,
            dispute: dispute as DisputeStatus | null,
            refunds: refunds.filter((one) => one.invoice_id === row.id),
            lot: lots.find((lot) => lot.org_id === row.org_id && lot.source_key === `order:${row.order_id}`),
            now,
          }),
        ),
        next: nextOf(rows, options.limit),
      };
    }),
  );
}

async function refundsFor(db: BillingTransaction, page: readonly InvoiceRow[]): Promise<RefundRow[]> {
  if (page.length === 0) return [];
  const ids = page.map((row) => row.id);
  return db
    .selectFrom('billing.refunds')
    .selectAll()
    .where('invoice_id', 'in', ids)
    .orderBy('created_at', 'desc')
    .execute();
}

async function packLotsFor(db: BillingTransaction, page: readonly InvoiceRow[]) {
  const packs = page.filter((row) => row.kind === 'pack' || row.kind === 'top_up');
  if (packs.length === 0) return [];
  return db
    .selectFrom('billing.credit_lots')
    .select(['org_id', 'source_key', 'granted', 'remaining'])
    .where('org_id', 'in', [...new Set(packs.map((row) => row.org_id))])
    .where(
      'source_key',
      'in',
      packs.map((row) => `order:${row.order_id}`),
    )
    .execute();
}

function opsInvoiceView(
  row: InvoiceRow,
  about: {
    orgName: string;
    dispute: DisputeStatus | null;
    refunds: readonly RefundRow[];
    lot: { granted: string; remaining: string } | undefined;
    now: Date;
  },
) {
  const { currency } = row;
  const disputed = about.dispute === 'open' || about.dispute === 'lost';
  const left = disputed ? 0 : leftOf(row, about.refunds);
  const offer = unusedOffer(row, about.lot, left, about.now);
  return {
    ...invoiceView(row, about.dispute),
    org_id: row.org_id,
    org_name: about.orgName,
    provider: row.provider,
    mode: row.mode as 'test' | 'live',
    payment_id: row.payment_id,
    refundable: { amount_minor: left, currency },
    refund_offer: about.lot === undefined ? null : { amount_minor: offer, currency },
    refunds: about.refunds.map(refundView),
  };
}

// A plan ---------------------------------------------------------------------------------------------

/** Ends the organization's paid plan now, because an operator said so. */
export async function endPlanOf(
  deps: PaymentDeps,
  orgId: OrgId,
  input: { refund: boolean; reason: string; by: string },
): Promise<void> {
  const row = await withOrg(deps.db, orgId, async (tx) => {
    // Answers not_found for an organization that isn't here.
    await deps.limits.snapshot(tx);
    return scoped(tx, (db) => liveSubscription(db, orgId));
  });
  const end = { reason: 'operator' as const, refund: input.refund ? input.reason : null, by: input.by };
  const ended = row !== undefined && (await askProvider(deps.logger, () => endSubscription(deps, row, end)));
  if (!ended) throw new DomainError('conflict', 'This organization has no paid plan to end.');
}
