// The billing catalog in memory (docs/design/billing-design.md, section 2): catalog.json, checked once
// when the process starts. The tiers, prices and credit rates an account names are read from here, so
// a call never waits for the database to know a price. The database keeps the permanent copy
// (apply.ts): a version this process doesn't know, because a newer release sold it, is read from there.

import { createHash } from 'node:crypto';
import {
  type BillingCatalog,
  BillingCatalogSchema,
  type BillingPeriod,
  type CatalogPack,
  type CatalogPlanPrice,
  type CreditEvent,
  type CreditRate,
  FREE_PLAN_KEY,
  MILLI_PER_CREDIT,
  type PlanFeature,
  PlanFeatureSchema,
  type PlanLimitName,
  type PlanLimits,
  PlanLimitsSchema,
} from '@devresponse/voice-contracts';
import file from '../../catalog.json' with { type: 'json' };
import type { BillingTransaction } from '../tables.ts';

/** One version of a tier's terms, as the rest of billing reads them. */
export interface PlanTerms {
  key: string;
  name: string;
  version: number;
  /** Set by an operator for one organization (Enterprise): its credits and limits are on the account. */
  agreed: boolean;
  onSale: boolean;
  /** Each month's credits, in thousandths; null on an agreed tier. */
  creditsMilli: number | null;
  features: readonly PlanFeature[];
  limits: PlanLimits | null;
  callLimitSeconds: number;
}

export interface PriceTerms {
  /** key@version */
  id: string;
  key: string;
  version: number;
  /** The tier it buys; null for one more phone number. */
  plan: { key: string; version: number } | null;
  period: BillingPeriod;
  currency: string;
  amountMinor: number;
  onSale: boolean;
}

export interface PackTerms {
  id: string;
  key: string;
  version: number;
  creditsMilli: number;
  currency: string;
  amountMinor: number;
  onSale: boolean;
}

export const itemId = (item: { key: string; version: number }): string => `${item.key}@${item.version}`;

/** A number of credits in thousandths. */
export const milliOf = (credits: number): number => credits * MILLI_PER_CREDIT;

/** The features of a list in the database, without any this release doesn't know. */
function knownFeatures(stored: readonly string[]): PlanFeature[] {
  return stored.flatMap((feature) => {
    const parsed = PlanFeatureSchema.safeParse(feature);
    return parsed.success ? [parsed.data] : [];
  });
}

export class Catalog {
  readonly file: BillingCatalog;
  /** sha256 of the file's content, the same however it is laid out. */
  readonly hash: string;
  readonly #plans = new Map<string, PlanTerms>();
  readonly #prices = new Map<string, PriceTerms>();
  readonly #packs = new Map<string, PackTerms>();

  constructor(input: unknown) {
    this.file = BillingCatalogSchema.parse(input);
    this.hash = createHash('sha256').update(JSON.stringify(this.file)).digest('hex');
    for (const plan of this.file.plans) {
      for (const version of plan.versions) {
        this.#plans.set(itemId({ key: plan.key, version: version.version }), {
          key: plan.key,
          name: plan.name,
          version: version.version,
          agreed: plan.agreed,
          onSale: version.on_sale,
          creditsMilli: version.credits === null ? null : milliOf(version.credits),
          features: version.features,
          limits: version.limits,
          callLimitSeconds: version.call_limit_seconds,
        });
        for (const price of version.prices) this.#addPrice(price, { key: plan.key, version: version.version });
      }
    }
    for (const price of this.file.extra_numbers) this.#addPrice(price, null);
    for (const pack of this.file.packs) this.#packs.set(itemId(pack), packTerms(pack));
  }

  #addPrice(price: CatalogPlanPrice, plan: PriceTerms['plan']): void {
    this.#prices.set(itemId(price), {
      id: itemId(price),
      key: price.key,
      version: price.version,
      plan,
      period: price.period,
      currency: price.currency,
      amountMinor: price.amount_minor,
      onSale: price.on_sale,
    });
  }

  /** Every version of every tier, in the file's order: the lowest tier first. */
  get plans(): PlanTerms[] {
    return [...this.#plans.values()];
  }

  get prices(): PriceTerms[] {
    return [...this.#prices.values()];
  }

  get packs(): PackTerms[] {
    return [...this.#packs.values()];
  }

  /** The tier's version on sale; undefined when the tier isn't sold any more. */
  onSale(key: string): PlanTerms | undefined {
    return this.plans.find((plan) => plan.key === key && plan.onSale);
  }

  /** What an organization has when it has bought nothing. */
  get free(): PlanTerms {
    const free = this.onSale(FREE_PLAN_KEY);
    if (free === undefined) throw new Error('unreachable: the catalog always has a free tier on sale');
    return free;
  }

  /** What an account an operator set up has, beside the operator's own terms: every feature. */
  get agreed(): PlanTerms {
    const agreed = this.plans.find((plan) => plan.agreed && plan.onSale);
    if (agreed === undefined) throw new Error('the catalog has no agreed tier on sale');
    return agreed;
  }

  plan(key: string, version: number): PlanTerms | undefined {
    return this.#plans.get(itemId({ key, version }));
  }

  price(id: string): PriceTerms | undefined {
    return this.#prices.get(id);
  }

  pack(id: string): PackTerms | undefined {
    return this.#packs.get(id);
  }

  /** The credit prices that apply now. */
  get rateVersion(): number {
    return this.file.rates.length;
  }

  rate(event: CreditEvent, version = this.rateVersion): CreditRate {
    const rate = this.file.rates[version - 1]?.events[event];
    if (rate === undefined) throw new Error(`no credit price for ${event} in version ${version}`);
    return rate;
  }

  /** Where the tier stands among the others, the lowest first; past the last for one this release doesn't know. */
  rank(planKey: string): number {
    const at = this.file.plans.findIndex((plan) => plan.key === planKey);
    return at === -1 ? this.file.plans.length : at;
  }

  /** What one more phone number costs each month; undefined where none is sold. */
  extraNumber(currency: string): PriceTerms | undefined {
    return this.prices.find((price) => price.plan === null && price.onSale && price.currency === currency);
  }

  /** The lowest tier on sale that has the feature: what a refusal names (`plan_required`). */
  lowestWith(feature: PlanFeature): PlanTerms | undefined {
    return this.plans.find((plan) => plan.onSale && plan.features.includes(feature));
  }

  /** The lowest tier on sale with room for `wanted`; one by agreement has it always. */
  lowestWithRoom(limit: PlanLimitName, wanted: number): PlanTerms | undefined {
    return this.plans.find((plan) => plan.onSale && (plan.limits === null || plan.limits[limit] >= wanted));
  }
}

function packTerms(pack: CatalogPack): PackTerms {
  return {
    id: itemId(pack),
    key: pack.key,
    version: pack.version,
    creditsMilli: milliOf(pack.credits),
    currency: pack.currency,
    amountMinor: pack.amount_minor,
    onSale: pack.on_sale,
  };
}

/** One version of a price: from this release's catalog, or from the database when a newer release sold it. */
export async function priceTerms(db: BillingTransaction, known: Catalog, id: string): Promise<PriceTerms> {
  const price = known.price(id);
  if (price !== undefined) return price;
  const row = await db.selectFrom('billing.prices').selectAll().where('id', '=', id).executeTakeFirst();
  if (row === undefined) throw new Error(`the catalog has no price ${id}`);
  return {
    id,
    key: row.key,
    version: row.version,
    plan: row.plan_key === null || row.plan_version === null ? null : { key: row.plan_key, version: row.plan_version },
    period: row.period as BillingPeriod,
    currency: row.currency,
    amountMinor: Number(row.amount_minor),
    onSale: row.on_sale,
  };
}

/** The catalog this release ships. */
export const catalog = new Catalog(file);

/**
 * One version of a tier: from this release's catalog, or from the database when a newer release sold
 * it. Throws when neither knows it, which the foreign key on billing.accounts rules out.
 */
export async function planTerms(
  db: BillingTransaction,
  known: Catalog,
  key: string,
  version: number,
): Promise<PlanTerms> {
  const plan = known.plan(key, version);
  if (plan !== undefined) return plan;
  const row = await db
    .selectFrom('billing.plan_versions as v')
    .innerJoin('billing.plans as p', 'p.key', 'v.plan_key')
    .select(['p.name', 'p.agreed', 'v.credits_milli', 'v.features', 'v.limits', 'v.call_limit_seconds', 'v.on_sale'])
    .where('v.plan_key', '=', key)
    .where('v.version', '=', version)
    .executeTakeFirst();
  if (row === undefined) throw new Error(`the catalog has no version ${version} of the tier ${key}`);
  return {
    key,
    name: row.name,
    version,
    agreed: row.agreed,
    onSale: row.on_sale,
    creditsMilli: row.credits_milli === null ? null : Number(row.credits_milli),
    features: knownFeatures(row.features),
    limits: row.limits === null ? null : PlanLimitsSchema.parse(row.limits),
    callLimitSeconds: row.call_limit_seconds,
  };
}
