// "Every payment at the provider matches an order, and the other way round." Each provider whose keys are
// set lists what it charged, and that is compared with our invoices; then what we call paid is asked for
// at the provider.

import { type AdapterLookup, type ChargeRecord, isVendorError } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { isOpen, type OpenProvider } from '../payments/deps.ts';
import type { InvoiceRow } from '../payments/invoices.ts';
import { scoped } from '../tables.ts';
import type { Finding, Looked } from './findings.ts';

export async function checkPayments(
  { db, adapters }: { db: Kysely<VoiceDatabase>; adapters: AdapterLookup },
  from: Date,
  to: Date,
): Promise<Looked> {
  const found: Finding[] = [];
  const silent: string[] = [];
  for (const { adapter } of adapters.adapters('payments')) {
    if (!isOpen(adapter)) continue;
    try {
      const charges = await adapter.charges(from, to);
      const invoices = await invoicesOf(db, adapter, { from, to, charges });
      found.push(...(await notHere(db, adapter, { charges, invoices, to })));
      found.push(...(await notThere(adapter, { charges, invoices })));
    } catch (error) {
      if (!isVendorError(error)) throw error;
      silent.push(`${adapter.id} doesn't answer (${error.kind})`);
    }
  }
  found.push(...(await ordersWithoutPayment(db, from, to)));
  return { found, since: from, unfinished: silent.length === 0 ? null : silent.join(', ') };
}

/** Our invoices from that time, and those of the charges listed. */
function invoicesOf(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  { from, to, charges }: { from: Date; to: Date; charges: readonly ChargeRecord[] },
): Promise<InvoiceRow[]> {
  const listed = charges.map((charge) => charge.id);
  return withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.invoices')
        .selectAll()
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where((eb) =>
          eb.or([
            eb.and([eb('issued_at', '>=', from), eb('issued_at', '<', to)]),
            ...(listed.length === 0 ? [] : [eb('charge_id', 'in', listed)]),
          ]),
        )
        .execute(),
    ),
  );
}

const totalOf = (charge: ChargeRecord): number => charge.amount.amountMinor + charge.tax.amountMinor;

const paidThere = ({ id, orderId, subscriptionId, ...charge }: ChargeRecord) => ({
  charge_id: id,
  order_id: orderId,
  subscription: subscriptionId,
  amount_minor: charge.amount.amountMinor,
  tax_minor: charge.tax.amountMinor,
  currency: charge.amount.currency,
});

/** What the provider was paid and we don't have, or have another way. */
async function notHere(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  { charges, invoices, to }: { charges: readonly ChargeRecord[]; invoices: readonly InvoiceRow[]; to: Date },
): Promise<Finding[]> {
  const ours = new Map(invoices.map((invoice) => [invoice.charge_id, invoice]));
  const found: Finding[] = [];
  for (const charge of charges) {
    if (charge.status !== 'paid' || totalOf(charge) === 0) continue;
    // Its news may still be on its way.
    if (charge.paidAt !== null && charge.paidAt >= to) continue;
    const invoice = ours.get(charge.id);
    const about = { subject: `${provider.id}:${charge.id}`, at: charge.createdAt };
    if (invoice === undefined) {
      const orgId = await soldHere(db, provider, charge);
      if (orgId === undefined) continue;
      const detail = { ...paidThere(charge), mode: provider.mode };
      found.push({ kind: 'payment_not_here', ...about, orgId, detail });
      continue;
    }
    const same =
      invoice.status === 'paid' &&
      invoice.currency === charge.amount.currency &&
      Number(invoice.amount_minor) === charge.amount.amountMinor &&
      Number(invoice.tax_minor) === charge.tax.amountMinor;
    if (same) continue;
    const here = {
      invoice_id: invoice.id,
      our_status: invoice.status,
      our_amount_minor: Number(invoice.amount_minor),
      our_tax_minor: Number(invoice.tax_minor),
      our_currency: invoice.currency,
    };
    const detail = { ...paidThere(charge), ...here };
    found.push({ kind: 'payment_differs', ...about, orgId: invoice.org_id, detail });
  }
  return found;
}

/**
 * Whether a payment we have no invoice of is ours to have, and whose; undefined when it isn't. The
 * account at the provider may sell something else too, which names neither an order nor an organization of
 * ours. Test keys are often shared between servers, each with the others' orders.
 */
async function soldHere(
  db: Kysely<VoiceDatabase>,
  provider: OpenProvider,
  { orderId, subscriptionId, orgId }: ChargeRecord,
): Promise<string | null | undefined> {
  const known = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const order =
        orderId === null
          ? undefined
          : await trx.selectFrom('billing.orders').select('org_id').where('id', '=', orderId).executeTakeFirst();
      if (order !== undefined || subscriptionId === null) return order;
      return trx
        .selectFrom('billing.subscriptions')
        .select('org_id')
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .where('provider_subscription_id', '=', subscriptionId)
        .executeTakeFirst();
    }),
  );
  if (known !== undefined) return known.org_id;
  const marked = orderId !== null || orgId !== null;
  return marked && provider.mode === 'live' ? orgId : undefined;
}

/** What we call paid, and the provider doesn't. */
async function notThere(
  provider: OpenProvider,
  { charges, invoices }: { charges: readonly ChargeRecord[]; invoices: readonly InvoiceRow[] },
): Promise<Finding[]> {
  const listed = new Set(charges.map((charge) => charge.id));
  const found: Finding[] = [];
  for (const invoice of invoices) {
    const total = Number(invoice.amount_minor) + Number(invoice.tax_minor);
    if (invoice.status !== 'paid' || total === 0 || listed.has(invoice.charge_id)) continue;
    // Its list may leave out what is old, or date it another way.
    const record = await provider.read({ kind: 'charge', id: invoice.charge_id });
    if (record?.kind === 'charge' && record.status === 'paid') continue;
    found.push({
      kind: 'payment_not_there',
      subject: `${provider.id}:${invoice.charge_id}`,
      orgId: invoice.org_id,
      at: invoice.issued_at,
      detail: {
        invoice_id: invoice.id,
        charge_id: invoice.charge_id,
        amount_minor: Number(invoice.amount_minor),
        currency: invoice.currency,
        status_there: record?.kind === 'charge' ? record.status : null,
      },
    });
  }
  return found;
}

/** What was given for money, with no paid invoice for it. */
async function ordersWithoutPayment(db: Kysely<VoiceDatabase>, from: Date, to: Date): Promise<Finding[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.orders as r')
        .select(['r.id', 'r.org_id', 'r.kind', 'r.amount_minor', 'r.currency', 'r.charge_id', 'r.completed_at'])
        .where('r.status', '=', 'paid')
        .where('r.amount_minor', '>', '0')
        .where('r.completed_at', '>=', from)
        .where('r.completed_at', '<', to)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('billing.invoices as i')
                .select('i.id')
                .whereRef('i.org_id', '=', 'r.org_id')
                .whereRef('i.order_id', '=', 'r.id')
                .where('i.status', '=', 'paid'),
            ),
          ),
        )
        .orderBy('r.id')
        .execute(),
    ),
  );
  return rows.map((row) => ({
    kind: 'order_without_payment',
    subject: row.id,
    orgId: row.org_id,
    ...(row.completed_at === null ? {} : { at: row.completed_at }),
    detail: {
      order: row.kind,
      amount_minor: Number(row.amount_minor),
      currency: row.currency,
      charge_id: row.charge_id,
    },
  }));
}
