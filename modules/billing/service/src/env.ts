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

/** A setting that is a list such as `CA-ON=13,CA-QC=14.975`: each name once, with its number. Or what is wrong. */
function numbersIn(text: string, form: RegExp, example: string): Map<string, number> | string {
  const numbers = new Map<string, number>();
  for (const part of text.split(',').map((one) => one.trim())) {
    if (part === '') continue;
    const [, name, value] = form.exec(part) ?? [];
    if (name === undefined || value === undefined) return `a list such as ${example}`;
    if (numbers.has(name)) return `${name} is there twice`;
    numbers.set(name, Number(value));
  }
  return numbers;
}

function refuse(context: z.RefinementCtx, message: string): typeof z.NEVER {
  context.addIssue({ code: 'custom', message });
  return z.NEVER;
}

function taxRates(text: string, context: z.RefinementCtx): TaxRates {
  const rates = numbersIn(text, RATE, 'CA-ON=13,CA-QC=14.975');
  if (typeof rates === 'string') return refuse(context, rates);
  // The federal tax is owed in all of Canada, so a province that was forgotten would be sold to without it.
  const missing = CANADA.filter((region) => !rates.has(region));
  if (missing.length > 0 && missing.length < CANADA.length) {
    return refuse(context, `the rates of ${missing.join(', ')} are missing (0 for none)`);
  }
  return rates;
}

/**
 * What we pay for: a minute of a call either way, a call handed to a person, a text segment either way, an
 * AI reply, an email, a phone number for a month, and the payment provider's part of each payment, in
 * percent and as an amount.
 */
export const UNIT_COST_NAMES = [
  'voice_in_minute',
  'voice_out_minute',
  'transfer',
  'text_sent',
  'text_received',
  'ai_reply',
  'email',
  'number_month',
  'payment_percent',
  'payment_fixed',
] as const;
export type UnitCostName = (typeof UNIT_COST_NAMES)[number];

/** In cents, and `payment_percent` in percent. */
export type UnitCosts = Readonly<Record<UnitCostName, number>>;

const UNIT_COST = /^([a-z_]{1,40})=(\d{1,6}(?:\.\d{1,6})?)$/;

function unitCosts(text: string, context: z.RefinementCtx): UnitCosts | null {
  const costs = numbersIn(text, UNIT_COST, 'voice_in_minute=4.5,text_sent=2');
  if (typeof costs === 'string') return refuse(context, costs);
  if (costs.size === 0) return null;
  const known: readonly string[] = UNIT_COST_NAMES;
  const other = [...costs.keys()].filter((name) => !known.includes(name));
  if (other.length > 0)
    return refuse(context, `${other.join(', ')}: not a cost, which are ${UNIT_COST_NAMES.join(', ')}`);
  // One left out would make every margin look better than it is.
  const missing = UNIT_COST_NAMES.filter((name) => !costs.has(name));
  if (missing.length > 0) return refuse(context, `${missing.join(', ')} missing (0 for none)`);
  return Object.fromEntries(costs) as UnitCosts;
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
    /**
     * What a unit costs us, in cents of CAD: `voice_in_minute=…,voice_out_minute=…,…`, every name of
     * UNIT_COST_NAMES. GET /v1/ops/billing/margins works with them, and answers 503 while they aren't set.
     * They are ours to know: never in this repository.
     */
    BILLING_UNIT_COSTS: z
      .string()
      .max(2_000)
      .optional()
      .transform((text, context) => unitCosts(text ?? '', context)),
  },
});
