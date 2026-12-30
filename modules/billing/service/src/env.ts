// Billing's settings (AGENTS.md rule 4). Optional, so every role starts without them.

import { defineEnv } from '@devresponse/voice-core';
import { z } from 'zod';

/** Canada's provinces and territories. */
export const CANADA = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'].map(
  (code) => `CA-${code}`,
);

/** The sales tax of each region, as a percentage; empty while no tax is added. */
export type TaxRates = ReadonlyMap<string, number>;

const RATE = /^([A-Z]{2}-[A-Z0-9]{1,3})=(\d{1,2}(?:\.\d{1,4})?)$/;

function taxRates(text: string, context: z.RefinementCtx): TaxRates {
  const rates = new Map<string, number>();
  const refuse = (message: string) => {
    context.addIssue({ code: 'custom', message });
    return z.NEVER;
  };
  const parts = text.split(',').map((part) => part.trim());
  for (const part of parts.filter((one) => one !== '')) {
    const [, region, rate] = RATE.exec(part) ?? [];
    if (region === undefined || rate === undefined) return refuse('a list such as CA-ON=13,CA-QC=14.975');
    if (rates.has(region)) return refuse(`${region} is there twice`);
    rates.set(region, Number(rate));
  }
  // The federal tax is owed in all of Canada, so a province that was forgotten would be sold to without it.
  const missing = CANADA.filter((region) => !rates.has(region));
  if (missing.length > 0 && missing.length < CANADA.length) {
    return refuse(`the rates of ${missing.join(', ')} are missing (0 for none)`);
  }
  return rates;
}

export const env = defineEnv({
  roles: ['edge', 'runner'],
  vars: {
    /**
     * The sales tax we add ourselves at a payment provider that adds none (Authorize.net), by where the
     * customer is: `CA-ON=13,CA-QC=14.975,…`, percentages by ISO 3166-2 region. All of Canada's
     * thirteen, or none. A region that isn't there pays none. Unset: no tax is added there. The
     * accountant says which rates (docs/design/billing-design.md, section 5 "Sales tax").
     */
    BILLING_TAX_RATES: z
      .string()
      .max(2_000)
      .optional()
      .transform((text, context) => taxRates(text ?? '', context)),
  },
});
