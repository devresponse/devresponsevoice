// The sales tax we add ourselves, for a payment provider that adds none (`BillingProvider.salesTax`): a
// rate for each region (BILLING_TAX_RATES), and the region each customer names when they buy.

import { DomainError, type Money, type OrgId } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { CANADA } from '../env.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import type { OpenProvider, PaymentDeps } from './deps.ts';

/** Checks the region a customer named (`invalid_input`). */
export function checkRegion(region: string): void {
  if (region.startsWith('CA-') && !CANADA.includes(region)) {
    throw new DomainError('invalid_input', `region must be a province or territory of Canada, such as CA-ON.`);
  }
}

/**
 * Keeps the region a customer names when they buy, and asks for one when none is known
 * and the tax goes by it. Answers whether it is another one than before.
 */
export async function takeRegion(
  db: BillingTransaction,
  deps: Pick<PaymentDeps, 'taxRates'>,
  provider: Pick<OpenProvider, 'salesTax'>,
  orgId: OrgId,
  known: string | null,
  region: string | undefined,
): Promise<boolean> {
  if (region === undefined) {
    if (known !== null || provider.salesTax || deps.taxRates.size === 0) return false;
    throw new DomainError(
      'invalid_input',
      'Say where the business is in `region`, such as CA-ON: its sales tax goes by that.',
    );
  }
  checkRegion(region);
  if (region === known) return false;
  await db.updateTable('billing.accounts').set({ tax_region: region }).where('org_id', '=', orgId).execute();
  return true;
}

/** What goes on top of the amount: null when the provider works that out. */
export async function salesTax(
  deps: PaymentDeps,
  provider: OpenProvider,
  orgId: OrgId,
  amount: Money,
): Promise<Money | null> {
  if (provider.salesTax) return null;
  const none = { amountMinor: 0, currency: amount.currency };
  if (deps.taxRates.size === 0 || amount.amountMinor === 0) return none;
  const region = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const row = await db
        .selectFrom('billing.accounts')
        .select('tax_region')
        .where('org_id', '=', orgId)
        .executeTakeFirst();
      return row?.tax_region ?? null;
    }),
  );
  if (region === null) {
    // It bought before there were rates. Its plan goes on, and somebody has to ask where it is.
    deps.logger.warn('a payment has no sales tax: nobody said where the customer is', { org_id: orgId });
    return none;
  }
  const percent = deps.taxRates.get(region) ?? 0;
  return { amountMinor: Math.round((amount.amountMinor * percent) / 100), currency: amount.currency };
}
