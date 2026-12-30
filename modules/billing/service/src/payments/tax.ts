// The sales tax we add ourselves, for a payment provider that adds none (`BillingProvider.salesTax`): a
// rate for each region (BILLING_TAX_RATES), and the region each customer names when they buy.

import { DomainError, type Money, type OrgId } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { CANADA } from '../env.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import type { OpenProvider, PaymentDeps } from './deps.ts';

/** Whether a purchase at this provider needs to know where the customer is. */
export const needsRegion = (deps: Pick<PaymentDeps, 'taxRates'>, provider: Pick<OpenProvider, 'salesTax'>): boolean =>
  !provider.salesTax && deps.taxRates.size > 0;

/** Checks the region a customer named (`invalid_input`). */
export function checkRegion(region: string): void {
  if (region.startsWith('CA-') && !CANADA.includes(region)) {
    throw new DomainError('invalid_input', `region must be a province or territory of Canada, such as CA-ON.`);
  }
}

export const saveRegion = (db: BillingTransaction, orgId: OrgId, region: string): Promise<unknown> =>
  db.updateTable('billing.accounts').set({ tax_region: region }).where('org_id', '=', orgId).execute();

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
