// Money that goes back (docs/design/billing-design.md, section 5): a pack's unused credits for 90 days,
// the unused part of a paid period when the business lost its claim or an operator ends the plan, a
// payment that didn't fit its order, and what an operator decides besides. A refund is written before the
// provider hears of it and names it there, so a repeated request or a lost answer never pays back twice.
// One made at the provider by hand is copied here when its message comes.

import {
  BILLING_PAYMENTS,
  DomainError,
  isVendorError,
  type OrgId,
  type OrgTransaction,
  type RefundRecord,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';
import { closeLot } from '../credits/ledger.ts';
import { type BillingDatabase, type BillingTransaction, scoped } from '../tables.ts';
import { holdingProvider, type OpenProvider, type PaymentDeps, reachableProvider } from './deps.ts';
import type { InvoiceRow } from './invoices.ts';
import { disputeOf, freezeLots, idsOf, lotsOf } from './paid-credits.ts';
import type { SubscriptionRow } from './subscriptions.ts';
import { topUpTakenBack } from './top-ups.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type RefundRow = Selectable<BillingDatabase['billing.refunds']>;
export type RefundKind = 'unused_credits' | 'unused_time' | 'amount' | 'order' | 'provider';
export type RefundStatus = 'waiting' | 'paid' | 'failed';

export function refundView(row: RefundRow) {
  const money = (amount: string | null) =>
    amount === null ? null : { amount_minor: Number(amount), currency: row.currency };
  return {
    id: row.id,
    kind: row.kind as RefundKind,
    amount: { amount_minor: Number(row.amount_minor), currency: row.currency },
    total: money(row.total_minor),
    status: row.status as RefundStatus,
    reason: row.reason,
    requested_by: row.requested_by,
    created_at: row.created_at.toISOString(),
  };
}

// How much may go back ----------------------------------------------------------------------------------

/** What is left of the invoice before tax, less every refund that didn't fail. */
export function leftOf(invoice: InvoiceRow, refunds: readonly RefundRow[]): number {
  const gone = refunds
    .filter((one) => one.invoice_id === invoice.id && one.status !== 'failed')
    .reduce((sum, one) => sum + Number(one.amount_minor), 0);
  return invoice.status === 'paid' ? Math.max(0, Number(invoice.amount_minor) - gone) : 0;
}

/** What the rules give back of a pack: its unused credits' share of the price, for 90 days. */
export function unusedOffer(
  invoice: InvoiceRow,
  lot: { granted: string; remaining: string } | undefined,
  left: number,
  now: Date,
): number {
  if (lot === undefined || invoice.paid_at === null) return 0;
  if (now.getTime() > invoice.paid_at.getTime() + BILLING_PAYMENTS.PACK_REFUND_DAYS * DAY_MS) return 0;
  const share = Math.floor((Number(invoice.amount_minor) * Number(lot.remaining)) / Number(lot.granted));
  return Math.min(left, share);
}

/** What is bought in the middle of a paid period, for the rest of it. */
const PART_PERIOD = ['upgrade', 'extra_number'];
const isPack = (invoice: Pick<InvoiceRow, 'kind'>): boolean => invoice.kind === 'pack' || invoice.kind === 'top_up';

/** Writes the refund down. The caller holds the account's lock. */
export async function addRefund(
  db: BillingTransaction,
  invoice: InvoiceRow,
  refund: { kind: RefundKind; amountMinor: number; reason: string; by: string | null; now: Date },
): Promise<string> {
  const id = newPrefixedId('refund', refund.now.getTime());
  await db
    .insertInto('billing.refunds')
    .values({
      id,
      org_id: invoice.org_id,
      invoice_id: invoice.id,
      provider: invoice.provider,
      mode: invoice.mode,
      kind: refund.kind,
      currency: invoice.currency,
      amount_minor: refund.amountMinor,
      status: 'waiting',
      reason: refund.reason,
      requested_by: refund.by,
      next_look_at: new Date(refund.now.getTime() + MINUTE_MS),
      created_at: refund.now,
    })
    .execute();
  // Nobody spends credits whose price is on its way back, and nothing buys them again.
  if (isPack(invoice)) {
    await freezeLots(db, idsOf(await lotsOf(db, invoice)), invoice.org_id, refund.now);
    await topUpTakenBack(db, invoice.org_id, refund.now);
  }
  return id;
}

const refundsOf = (db: BillingTransaction, invoice: Pick<InvoiceRow, 'org_id' | 'id'>) =>
  db
    .selectFrom('billing.refunds')
    .selectAll()
    .where('org_id', '=', invoice.org_id)
    .where('invoice_id', '=', invoice.id)
    .execute();

/** Pays an invoice back, in whole or in part, because an operator said so. */
export async function refundInvoice(
  deps: PaymentDeps,
  input: { invoiceId: string; amountMinor: number | null; reason: string; by: string },
): Promise<RefundRow> {
  const found = await withPlatform(deps.db, (tx) =>
    scoped(tx, (db) =>
      db.selectFrom('billing.invoices').selectAll().where('id', '=', input.invoiceId).executeTakeFirst(),
    ),
  );
  if (found === undefined) throw new DomainError('not_found', `There is no invoice ${input.invoiceId}.`);
  reachableProvider(deps.adapters, found);
  const orgId = found.org_id;
  const id = await withOrg(deps.db, orgId, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
    return scoped(tx, async (db) => {
      const invoice = await db
        .selectFrom('billing.invoices')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('id', '=', found.id)
        .executeTakeFirstOrThrow();
      if (invoice.status !== 'paid') throw new DomainError('conflict', "This invoice isn't paid.");
      if (((await disputeOf(db, invoice))?.status ?? 'won') !== 'won') {
        throw new DomainError('conflict', 'This payment is disputed: the bank decides about its money.');
      }
      const left = leftOf(invoice, await refundsOf(db, invoice));
      if (left === 0) throw new DomainError('conflict', 'All of this invoice went back already.');
      const [lot] = isPack(invoice) ? await lotsOf(db, invoice) : [];
      const offer = unusedOffer(invoice, lot, left, now);
      const amountMinor = input.amountMinor ?? offer;
      if (amountMinor === 0) {
        throw new DomainError(
          'conflict',
          isPack(invoice)
            ? 'The rules give nothing back: its credits are used, or it was bought more than 90 days ago. Name an amount to pay back anyway.'
            : 'Name the amount: only a pack of credits has unused credits to go by.',
        );
      }
      if (amountMinor > left) {
        throw new DomainError('invalid_input', `At most ${left} cents of this invoice are left to pay back.`);
      }
      return addRefund(db, invoice, {
        kind: input.amountMinor === null ? 'unused_credits' : 'amount',
        amountMinor,
        reason: input.reason,
        by: input.by,
        now,
      });
    });
  });
  await payBackSoon(deps, orgId, id);
  return withOrg(deps.db, orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.refunds')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ),
  );
}

/** The unused part of the period a subscription is paid for, upgrades included, by the time left. */
export async function refundUnusedTime(
  tx: OrgTransaction,
  row: SubscriptionRow,
  refund: { reason: string; by: string | null; now: Date },
): Promise<string[]> {
  const { now } = refund;
  if (row.period_end <= now) return [];
  return scoped(tx, async (db) => {
    const invoices = await db
      .selectFrom('billing.invoices')
      .selectAll()
      .where('org_id', '=', row.org_id)
      .where('subscription_id', '=', row.id)
      .where('status', '=', 'paid')
      .where((eb) =>
        eb.or([
          eb.and([eb('kind', 'in', ['plan', 'renewal']), eb('period_end', '>', now)]),
          eb.and([eb('kind', 'in', PART_PERIOD), eb('paid_at', '>=', row.period_start)]),
        ]),
      )
      .orderBy('issued_at')
      .execute();
    const ids: string[] = [];
    for (const invoice of invoices) {
      if (((await disputeOf(db, invoice))?.status ?? 'won') !== 'won') continue;
      const start = (PART_PERIOD.includes(invoice.kind) ? invoice.paid_at : invoice.period_start) ?? row.period_start;
      const end = invoice.period_end ?? row.period_end;
      const share = (end.getTime() - now.getTime()) / (end.getTime() - start.getTime());
      const amountMinor = Math.min(
        leftOf(invoice, await refundsOf(db, invoice)),
        Math.floor(Number(invoice.amount_minor) * Math.min(1, share)),
      );
      if (amountMinor > 0) ids.push(await addRefund(db, invoice, { ...refund, kind: 'unused_time', amountMinor }));
    }
    return ids;
  });
}

/**
 * The sales tax that goes back with this refund: its part of the invoice's, never more than is left of it,
 * and all that is left with the last part, so that parts which make up the whole bring back the whole tax.
 */
function taxOf(invoice: InvoiceRow, refund: RefundRow, others: readonly RefundRow[]): number {
  const tax = Number(invoice.tax_minor);
  const share = (one: RefundRow) => Math.round((tax * Number(one.amount_minor)) / Number(invoice.amount_minor));
  const gone = others.filter((one) => one.id !== refund.id && one.status !== 'failed');
  const taxGone = gone.reduce(
    (sum, one) => sum + (one.total_minor === null ? share(one) : Number(one.total_minor) - Number(one.amount_minor)),
    0,
  );
  const left = Math.max(0, tax - taxGone);
  const amount = gone.reduce((sum, one) => sum + Number(one.amount_minor), Number(refund.amount_minor));
  return amount >= Number(invoice.amount_minor) ? left : Math.min(left, share(refund));
}

// At the provider -----------------------------------------------------------------------------------------

/** Pays it back now; when the provider doesn't answer, the job does within minutes. */
export async function payBackSoon(deps: PaymentDeps, orgId: OrgId, id: string): Promise<void> {
  try {
    await lookAtRefund(deps, orgId, id);
  } catch (error) {
    if (!isVendorError(error)) throw error;
    deps.logger.warn("the provider hasn't taken a refund yet", { refund_id: id, kind: error.kind });
  }
}

/** Asks the provider for the refund, or what became of it. Answers false when this server can't reach it. */
export async function lookAtRefund(deps: PaymentDeps, orgId: OrgId, id: string): Promise<boolean> {
  const now = deps.now();
  const found = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const row = await db
        .selectFrom('billing.refunds')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (row === undefined || row.status !== 'waiting') return null;
      const age = now.getTime() - row.created_at.getTime();
      const wait = row.provider_refund_id !== null ? 6 * HOUR_MS : age < HOUR_MS ? 5 * MINUTE_MS : HOUR_MS;
      await db
        .updateTable('billing.refunds')
        .set({ next_look_at: new Date(now.getTime() + wait) })
        .where('org_id', '=', orgId)
        .where('id', '=', id)
        .execute();
      const invoice = await db
        .selectFrom('billing.invoices')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('id', '=', row.invoice_id)
        .executeTakeFirstOrThrow();
      return { row, invoice, tax: taxOf(invoice, row, await refundsOf(db, invoice)) };
    }),
  );
  if (found === null) return true;
  const { row, invoice, tax } = found;
  const provider = holdingProvider(deps.adapters, row);
  if (provider === null) return false;
  if (row.provider_refund_id !== null) {
    const record = await provider.read({ kind: 'refund', id: row.provider_refund_id });
    if (record?.kind === 'refund') await settleRefund(deps, provider, record);
    return true;
  }
  const { currency } = row;
  const amountMinor = Number(row.amount_minor);
  try {
    const record = await provider.refund({
      refundId: row.id,
      chargeId: invoice.charge_id,
      amount: { amountMinor, currency },
      tax: provider.salesTax ? null : { amountMinor: tax, currency },
      reason: row.reason,
    });
    // It can't give part of a payment back before the bank has it, a day or a weekend later.
    if (record === null) await waitForBank(deps, row, amountMinor + tax, now);
    else await settleRefund(deps, provider, record);
  } catch (error) {
    // It says no and will again: the payment is unknown there, or more went back than we know of.
    if (!isVendorError(error) || (error.kind !== 'invalid_request' && error.kind !== 'not_found')) throw error;
    await giveUp(deps, row, error.message);
  }
  return true;
}

/** Writes down what will go back, which also says that the provider answered, and asks again in some hours. */
async function waitForBank(deps: PaymentDeps, refund: RefundRow, totalMinor: number, now: Date): Promise<void> {
  await withOrg(deps.db, refund.org_id, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.refunds')
        .set({ total_minor: totalMinor, next_look_at: new Date(now.getTime() + 3 * HOUR_MS) })
        .where('org_id', '=', refund.org_id)
        .where('id', '=', refund.id)
        .where('status', '=', 'waiting')
        .where('provider_refund_id', 'is', null)
        .execute(),
    ),
  );
}

/** A refund the provider refuses: the credits it held back are free again, and an operator hears of it. */
async function giveUp(deps: PaymentDeps, refund: RefundRow, why: string): Promise<void> {
  await withOrg(deps.db, refund.org_id, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
    await scoped(tx, async (db) => {
      const gone = await db
        .updateTable('billing.refunds')
        .set({ status: 'failed', next_look_at: null })
        .where('org_id', '=', refund.org_id)
        .where('id', '=', refund.id)
        .where('status', '=', 'waiting')
        .returning('invoice_id')
        .executeTakeFirst();
      if (gone === undefined) return;
      const invoice = await db
        .selectFrom('billing.invoices')
        .selectAll()
        .where('org_id', '=', refund.org_id)
        .where('id', '=', gone.invoice_id)
        .executeTakeFirstOrThrow();
      if (isPack(invoice)) await settleLots(db, invoice, 'failed', now);
    });
  });
  deps.logger.error('a refund failed', { alert: 'billing', org_id: refund.org_id, refund_id: refund.id, why });
}

/** Copies what the provider says of a refund: ours by its ID, or one made there by hand. */
export async function settleRefund(
  deps: PaymentDeps,
  provider: OpenProvider,
  record: RefundRecord,
): Promise<'done' | 'ignored'> {
  const found = await withPlatform(deps.db, (tx) =>
    scoped(tx, async (db) => {
      const row = await db
        .selectFrom('billing.refunds')
        .select(['org_id', 'invoice_id'])
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where((eb) =>
          eb.or([
            eb('provider_refund_id', '=', record.id),
            ...(record.refundId === null ? [] : [eb('id', '=', record.refundId)]),
          ]),
        )
        .executeTakeFirst();
      if (row !== undefined || record.paymentId === null) return row;
      const invoice = await db
        .selectFrom('billing.invoices')
        .select(['org_id', 'id as invoice_id'])
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('payment_id', '=', record.paymentId)
        .executeTakeFirst();
      return invoice;
    }),
  );
  if (found === undefined) return 'ignored';
  const orgId = found.org_id;
  await withOrg(deps.db, orgId, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
    await scoped(tx, async (db) => {
      const invoice = await db
        .selectFrom('billing.invoices')
        .selectAll()
        .where('org_id', '=', orgId)
        .where('id', '=', found.invoice_id)
        .executeTakeFirstOrThrow();
      const paid = Number(invoice.amount_minor) + Number(invoice.tax_minor);
      const refunds = await refundsOf(db, invoice);
      const known =
        refunds.find(
          (one) => one.provider_refund_id === record.id || (record.refundId !== null && one.id === record.refundId),
        ) ??
        // A payment taken back before it settled can't name our refund. All of a payment goes back once, so
        // it is the one that waits for all of it.
        (record.refundId === null && record.total.amountMinor === paid
          ? refunds.find(
              (one) =>
                one.status === 'waiting' &&
                one.provider_refund_id === null &&
                one.amount_minor === invoice.amount_minor,
            )
          : undefined);
      const row = known ?? (await copyOfHandMade(db, invoice, record));
      if (known === undefined && isPack(invoice)) await topUpTakenBack(db, orgId, now);
      // An older read says nothing new. A paid one can still fail, when the bank sends it back.
      if (known !== undefined && row.status !== 'waiting' && record.status === 'waiting') return;
      await db
        .updateTable('billing.refunds')
        .set({
          provider_refund_id: record.id,
          total_minor: record.total.amountMinor,
          status: record.status,
          next_look_at: record.status === 'waiting' ? new Date(now.getTime() + 6 * HOUR_MS) : null,
        })
        .where('org_id', '=', orgId)
        .where('id', '=', row.id)
        .execute();
      const total = (await refundsOf(db, invoice))
        .filter((one) => one.status !== 'failed')
        .reduce((sum, one) => sum + Number(one.total_minor ?? 0), 0);
      await db
        .updateTable('billing.invoices')
        .set({ refunded_minor: Math.min(total, paid) })
        .where('org_id', '=', orgId)
        .where('id', '=', invoice.id)
        .execute();
      if (known !== undefined && known.status === record.status) return;
      if (isPack(invoice)) await settleLots(db, invoice, record.status, now);
      if (record.status === 'failed') {
        deps.logger.error('a refund failed', { alert: 'billing', org_id: orgId, refund_id: row.id });
      }
    });
  });
  return 'done';
}

/** Closes a pack that was paid back, or gives its credits free again when the refund failed. */
async function settleLots(db: BillingTransaction, invoice: InvoiceRow, status: RefundStatus, now: Date): Promise<void> {
  const lots = await lotsOf(db, invoice);
  if (status === 'waiting') return freezeLots(db, idsOf(lots), invoice.org_id, now);
  if (status === 'paid') {
    for (const lot of lots) await closeLot(db, { orgId: lot.org_id, lotId: lot.id, reason: 'refund', now });
    return;
  }
  if (((await disputeOf(db, invoice))?.status ?? 'won') === 'won')
    await freezeLots(db, idsOf(lots), invoice.org_id, null);
}

/** A refund somebody made at the provider: its amount before tax is worked out from the invoice's. */
async function copyOfHandMade(db: BillingTransaction, invoice: InvoiceRow, record: RefundRecord): Promise<RefundRow> {
  const paid = Number(invoice.amount_minor) + Number(invoice.tax_minor);
  const amountMinor = Math.max(1, Math.round((record.total.amountMinor * Number(invoice.amount_minor)) / paid));
  return db
    .insertInto('billing.refunds')
    .values({
      id: newPrefixedId('refund', record.createdAt.getTime()),
      org_id: invoice.org_id,
      invoice_id: invoice.id,
      provider: invoice.provider,
      mode: invoice.mode,
      provider_refund_id: record.id,
      kind: 'provider',
      currency: invoice.currency,
      amount_minor: amountMinor,
      total_minor: record.total.amountMinor,
      status: 'waiting',
      reason: 'Made at the payment provider',
      requested_by: null,
      next_look_at: record.createdAt,
      created_at: record.createdAt,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
