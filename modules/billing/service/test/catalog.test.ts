// The catalog file and its copy in the database (docs/design/billing-design.md, sections 2, 3 and 8).

import {
  type BillingCatalog,
  BillingCatalogSchema,
  creditPrice,
  PLAN_FEATURES,
  unitsFor,
} from '@devresponse/voice-contracts';
import { withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import file from '../catalog.json' with { type: 'json' };
import { ensureCatalog, lastCatalogRun, runCatalog } from '../src/catalog/apply.ts';
import { Catalog, catalog, planTerms } from '../src/catalog/catalog.ts';
import { scoped } from '../src/tables.ts';
import { clearCatalog } from './helpers.ts';

const NOW = new Date('2026-12-30T12:00:00Z');

/** The catalog file with changes made to a copy. */
function changed(change: (copy: BillingCatalog) => void): Catalog {
  const copy = BillingCatalogSchema.parse(file);
  change(copy);
  return new Catalog(copy);
}

describe('the catalog file', () => {
  it('holds the approved tiers', () => {
    const summary = catalog.plans.map((plan) => ({
      key: plan.key,
      credits: plan.creditsMilli === null ? null : plan.creditsMilli / 1000,
      agents: plan.limits?.agents ?? null,
      features: plan.features.length,
    }));
    expect(summary).toEqual([
      { key: 'free', credits: 300, agents: 1, features: 0 },
      { key: 'starter', credits: 2000, agents: 2, features: 5 },
      { key: 'pro', credits: 6000, agents: 5, features: PLAN_FEATURES.length - 1 },
      { key: 'enterprise', credits: null, agents: null, features: PLAN_FEATURES.length },
    ]);
    expect(catalog.prices.map((price) => [price.id, price.amountMinor])).toEqual([
      ['starter-month-cad@1', 3700],
      ['starter-year-cad@1', 37000],
      ['pro-month-cad@1', 8700],
      ['pro-year-cad@1', 87000],
      ['extra-number-month-cad@1', 300],
    ]);
    expect(catalog.packs.map((pack) => [pack.creditsMilli / 1000, pack.amountMinor])).toEqual([
      [500, 1200],
      [1000, 2000],
      [2500, 4500],
    ]);
  });

  it('names the lowest tier that has a feature', () => {
    expect(catalog.lowestWith('texts')?.key).toBe('starter');
    expect(catalog.lowestWith('campaigns')?.key).toBe('pro');
    // Texts and calls that cost no credits are never part of a tier someone can buy.
    expect(catalog.lowestWith('one_time_codes')?.key).toBe('enterprise');
  });

  it('names the lowest tier with room for more', () => {
    expect(catalog.lowestWithRoom('phone_numbers', 1)?.key).toBe('starter');
    expect(catalog.lowestWithRoom('agents', 3)?.key).toBe('pro');
    expect(catalog.lowestWithRoom('agents', 6)?.key).toBe('enterprise');
  });

  it('prices a whole use once, rounded up', () => {
    const minute = catalog.rate('voice_in');
    expect(creditPrice(minute, 60)).toBe(10_000);
    expect(creditPrice(minute, 1)).toBe(167);
    expect(creditPrice(minute, 0)).toBe(0);
    // 7,200 seconds are 120 minutes, whatever the readings in between were.
    expect(creditPrice(minute, 7_200)).toBe(1_200_000);
    expect(unitsFor(minute, 50_000)).toBe(300);
    expect(unitsFor(minute, 166)).toBe(0);
    expect(unitsFor({ milli: 0, per: 1 }, 5)).toBe(Number.POSITIVE_INFINITY);
  });

  it('refuses a file that contradicts itself', () => {
    expect(() => changed((copy) => copy.plans.push(copy.plans[1] as BillingCatalog['plans'][number]))).toThrow();
    expect(() => changed((copy) => copy.plans.splice(0, 1))).toThrow();
    expect(() =>
      changed((copy) => {
        copy.trial.plan = 'platinum';
      }),
    ).toThrow();
  });
});

describe('the catalog in the database', () => {
  const database = useTestDatabase();

  beforeEach(async () => {
    await database.ready();
    await clearCatalog(database);
  });

  it('applies the file once, and again only when it changes', async () => {
    expect(await ensureCatalog(database.db, catalog, NOW)).toBe('applied');
    expect(await ensureCatalog(database.db, catalog, NOW)).toBe('current');
    const run = await lastCatalogRun(database.db);
    expect(run).toMatchObject({ kind: 'apply', status: 'done', fileHash: catalog.hash });
    const verified = await runCatalog(database.db, catalog, { kind: 'verify', requestedBy: 'usr_op', now: NOW });
    expect(verified).toMatchObject({ status: 'done', result: { added: [], sale_changed: [], conflicts: [] } });
  });

  it('puts a new version on sale and takes the old one off, which keeps its terms', async () => {
    await ensureCatalog(database.db, catalog, NOW);
    const next = changed((copy) => {
      const starter = copy.plans[1] as BillingCatalog['plans'][number];
      const old = starter.versions[0] as (typeof starter.versions)[number];
      starter.versions.push({
        ...structuredClone(old),
        version: 2,
        credits: 2500,
        prices: old.prices.map((price) => ({ ...price, version: 2, amount_minor: price.amount_minor + 200 })),
      });
      old.on_sale = false;
      for (const price of old.prices) price.on_sale = false;
    });
    const planned = await runCatalog(database.db, next, { kind: 'plan', requestedBy: null, now: NOW });
    expect(planned.result).toEqual({
      added: ['plan starter@2', 'price starter-month-cad@2', 'price starter-year-cad@2'],
      sale_changed: ['plan starter@1', 'price starter-month-cad@1', 'price starter-year-cad@1'],
      conflicts: [],
    });
    expect(await ensureCatalog(database.db, next, NOW)).toBe('applied');
    const [older, newer] = await withPlatform(database.db, (tx) =>
      // The older release reads the version it doesn't know from the database.
      scoped(tx, async (db) => [await planTerms(db, next, 'starter', 1), await planTerms(db, catalog, 'starter', 2)]),
    );
    expect(older).toMatchObject({ creditsMilli: 2_000_000, onSale: false });
    expect(newer).toMatchObject({
      creditsMilli: 2_500_000,
      onSale: true,
      features: catalog.plan('starter', 1)?.features,
    });
  });

  it("refuses to change a written version's terms, and then changes nothing", async () => {
    await ensureCatalog(database.db, catalog, NOW);
    const wrong = changed((copy) => {
      const starter = copy.plans[1]?.versions[0];
      if (starter !== undefined) starter.credits = 9_999;
      const pack = copy.packs[0];
      if (pack !== undefined) pack.on_sale = false;
    });
    await expect(ensureCatalog(database.db, wrong, NOW)).rejects.toThrow('starter@1');
    const pack = await withPlatform(database.db, (tx) =>
      scoped(tx, (db) =>
        db.selectFrom('billing.packs').select('on_sale').where('id', '=', 'pack-500-cad@1').executeTakeFirst(),
      ),
    );
    expect(pack?.on_sale).toBe(true);
  });

  it('is the same for a database that refuses the change by itself', async () => {
    await ensureCatalog(database.db, catalog, NOW);
    await expect(
      withPlatform(database.db, (tx) =>
        scoped(tx, (db) => db.updateTable('billing.prices').set({ amount_minor: 1 }).execute()),
      ),
    ).rejects.toThrow('permission denied');
  });
});
