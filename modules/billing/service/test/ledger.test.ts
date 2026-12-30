// The credit ledger on Postgres (docs/design/billing-design.md, sections 3 and 8).

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import {
  type CreditGrant,
  closeEndedLots,
  closeLot,
  creditBalance,
  grantCredits,
  holdCredits,
  lockAccount,
  releaseHold,
  returnCredits,
  unbalancedLots,
  useCredits,
} from '../src/credits/ledger.ts';
import { type BillingTransaction, scoped } from '../src/tables.ts';
import { clearLimits, ensureOrg } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_ledger_a';
const OTHER = 'org_ledger_b';
const NOW = new Date('2026-12-30T12:00:00Z');
const day = (days: number): Date => new Date(NOW.getTime() + days * 86_400_000);

const inOrg = <T>(orgId: string, work: (db: BillingTransaction, tx: OrgTransaction) => Promise<T>): Promise<T> =>
  database.driver.inTransaction(orgId, (tx) =>
    scoped(tx, async (db) => {
      await lockAccount(db, orgId);
      return work(db, tx);
    }),
  );

const grant = (change: Partial<CreditGrant> = {}): CreditGrant => ({
  orgId: ORG,
  kind: 'plan',
  milli: 300_000,
  startsAt: NOW,
  expiresAt: day(30),
  sourceKey: 'plan:2026-12-30',
  now: NOW,
  ...change,
});
const use = (key: string, milli: number, now = NOW) => ({
  orgId: ORG,
  key,
  milli,
  usageId: null,
  rateVersion: 1,
  now,
});

/** Writes a usage row and takes its credits, as metering does; answers the row's id. */
async function usage(db: BillingTransaction, source: string, milli: number): Promise<string> {
  const row = await db
    .insertInto('billing.usage')
    .values({
      org_id: ORG,
      kind: 'sms_segments',
      quantity: '1',
      source_module: 'sms',
      source_id: source,
      vendor: 'twilio',
      paid_by: 'deployment',
      at: NOW,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await useCredits(db, { ...use(`usage:${row.id}`, milli), usageId: row.id });
  return row.id;
}

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  for (const orgId of [ORG, OTHER]) {
    await ensureOrg(database, orgId);
    await withPlatform(database.db, (tx) =>
      scoped(tx, (db) =>
        db
          .insertInto('billing.accounts')
          .values({
            org_id: orgId,
            state: 'free',
            currency: 'CAD',
            cycle_start: NOW,
            cycle_end: day(30),
            cycle_anchor: NOW,
          })
          .execute(),
      ),
    );
  }
});

/** Every balance is the sum of its entries, whatever a test did. */
async function balanced(): Promise<void> {
  expect(await withPlatform(database.db, (tx) => scoped(tx, unbalancedLots))).toEqual([]);
}

describe('lots', () => {
  it('uses the lot that ends first, and one that never ends last', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant({ kind: 'pack', milli: 500_000, expiresAt: null, sourceKey: 'order:1' }));
      await grantCredits(db, grant({ kind: 'plan', milli: 300_000, expiresAt: day(30), sourceKey: 'plan:1' }));
      await grantCredits(db, grant({ kind: 'promo', milli: 100_000, expiresAt: day(10), sourceKey: 'promo:1' }));
      expect(await useCredits(db, use('u1', 350_000))).toEqual({ charged: 350_000, absorbed: 0 });
      const { lots, available } = await creditBalance(db, ORG, NOW);
      expect(lots.map((lot) => [lot.kind, lot.remaining])).toEqual([
        ['plan', 50_000],
        ['pack', 500_000],
      ]);
      expect(available).toBe(550_000);
    });
    await balanced();
  });

  it('grants once for one source, and nothing for 0', async () => {
    await inOrg(ORG, async (db) => {
      expect(await grantCredits(db, grant())).toMatchObject({ kind: 'plan', remaining: 300_000 });
      expect(await grantCredits(db, grant({ milli: 999_000 }))).toBeNull();
      expect(await grantCredits(db, grant({ milli: 0, sourceKey: 'plan:none' }))).toBeNull();
      expect((await creditBalance(db, ORG, NOW)).available).toBe(300_000);
    });
    await balanced();
  });

  it('leaves out lots that ended, are frozen or start later', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant({ milli: 1_000, startsAt: day(-30), expiresAt: NOW, sourceKey: 'ended' }));
      await grantCredits(db, grant({ milli: 2_000, startsAt: day(1), sourceKey: 'later' }));
      const frozen = await grantCredits(db, grant({ milli: 4_000, sourceKey: 'frozen' }));
      await db
        .updateTable('billing.credit_lots')
        .set({ frozen_at: NOW })
        .where('id', '=', frozen?.id ?? '')
        .execute();
      await grantCredits(db, grant({ milli: 8_000, sourceKey: 'usable' }));
      expect((await creditBalance(db, ORG, NOW)).available).toBe(8_000);
      expect((await creditBalance(db, ORG, day(1))).available).toBe(10_000);
      expect(await closeEndedLots(db, ORG, NOW)).toBe(1_000);
      expect(await closeEndedLots(db, ORG, NOW)).toBe(0);
    });
    await balanced();
  });
});

describe('uses', () => {
  it('never makes a balance negative: the rest is absorbed', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant({ milli: 10_000 }));
      expect(await useCredits(db, use('u1', 12_500))).toEqual({ charged: 10_000, absorbed: 2_500 });
      expect(await useCredits(db, use('u2', 1))).toEqual({ charged: 0, absorbed: 1 });
      expect((await creditBalance(db, ORG, NOW)).available).toBe(0);
    });
    await balanced();
  });

  it('charges a retried use once', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant());
      const first = await useCredits(db, use('u1', 20_000));
      expect(await useCredits(db, use('u1', 20_000))).toEqual(first);
      expect((await creditBalance(db, ORG, NOW)).available).toBe(280_000);
    });
  });

  it('gives credits back to the lots they came from, once and never more than was taken', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant({ milli: 3_000, expiresAt: day(1), sourceKey: 'first' }));
      await grantCredits(db, grant({ milli: 10_000, expiresAt: null, kind: 'pack', sourceKey: 'second' }));
      const text = await usage(db, 'SM1', 6_000);
      const back = (key: string, milli: number) =>
        returnCredits(db, { ...use(key, milli), usageId: text, ofUsage: [text] });
      expect(await back('back:1', 4_000)).toBe(4_000);
      expect(await back('back:1', 4_000)).toBe(4_000);
      const { lots } = await creditBalance(db, ORG, NOW);
      expect(lots.map((lot) => lot.remaining)).toEqual([1_000, 10_000]);
      expect(await back('back:2', 9_000)).toBe(2_000);
    });
    await balanced();
  });

  it('never overspends with 100 uses at once', async () => {
    await inOrg(ORG, (db) => grantCredits(db, grant({ milli: 60_000 })));
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, index) => inOrg(ORG, (db) => useCredits(db, use(`many:${index}`, 1_000)))),
    );
    expect(results.reduce((sum, result) => sum + result.charged, 0)).toBe(60_000);
    expect(results.reduce((sum, result) => sum + result.absorbed, 0)).toBe(40_000);
    expect(await inOrg(ORG, async (db) => (await creditBalance(db, ORG, NOW)).available)).toBe(0);
    await balanced();
  });
});

describe('holds', () => {
  it('sets credits aside for what runs, less when less is left, and never twice', async () => {
    await inOrg(ORG, async (db) => {
      await grantCredits(db, grant({ milli: 80_000 }));
      const hold = (key: string, milli: number, now = NOW) =>
        holdCredits(db, { orgId: ORG, key, milli, expiresAt: new Date(now.getTime() + 900_000), now });
      expect(await hold('call:1', 50_000)).toBe(50_000);
      expect(await hold('call:2', 50_000)).toBe(30_000);
      expect(await hold('call:3', 50_000)).toBe(0);
      // A hold grows to a new total; it isn't added to the one before.
      expect(await hold('call:1', 60_000)).toBe(50_000);
      expect((await creditBalance(db, ORG, NOW)).available).toBe(0);
      expect((await creditBalance(db, ORG, NOW, 'call:2')).available).toBe(30_000);
      await releaseHold(db, ORG, 'call:2');
      expect((await creditBalance(db, ORG, NOW)).available).toBe(30_000);
      // The process died: its hold lapses by itself.
      expect((await creditBalance(db, ORG, new Date(NOW.getTime() + 900_000))).available).toBe(80_000);
    });
  });

  it('never holds more than there is, with 40 calls arriving at once', async () => {
    await inOrg(ORG, (db) => grantCredits(db, grant({ milli: 500_000 })));
    const held = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        inOrg(ORG, (db) =>
          holdCredits(db, { orgId: ORG, key: `call:${index}`, milli: 50_000, expiresAt: day(1), now: NOW }),
        ),
      ),
    );
    expect(held.filter((milli) => milli === 50_000)).toHaveLength(10);
    expect(held.filter((milli) => milli === 0)).toHaveLength(30);
  });
});

describe('the record', () => {
  it("can't be edited or deleted by the application", async () => {
    const lot = await inOrg(ORG, (db) => grantCredits(db, grant()));
    const attempt = (work: (db: BillingTransaction) => Promise<unknown>) => inOrg(ORG, work);
    await expect(
      attempt((db) => db.updateTable('billing.credit_entries').set({ amount: 1 }).execute()),
    ).rejects.toThrow('permission denied');
    await expect(attempt((db) => db.deleteFrom('billing.credit_entries').execute())).rejects.toThrow(
      'permission denied',
    );
    await expect(
      attempt((db) =>
        db
          .updateTable('billing.credit_lots')
          .set({ remaining: -1 })
          .where('id', '=', lot?.id ?? '')
          .execute(),
      ),
    ).rejects.toThrow('credit_lots');
  });

  it("belongs to one organization: another one can't see, use or add to it", async () => {
    const lot = await inOrg(ORG, async (db) => {
      const made = await grantCredits(db, grant());
      await holdCredits(db, { orgId: ORG, key: 'call:1', milli: 1_000, expiresAt: day(1), now: NOW });
      return made;
    });
    await inOrg(OTHER, async (db, tx) => {
      expect((await creditBalance(db, OTHER, NOW)).available).toBe(0);
      expect((await creditBalance(db, ORG, NOW)).available).toBe(0);
      for (const table of ['billing.credit_lots', 'billing.credit_entries', 'billing.credit_holds'] as const) {
        const rows = await inModule(tx, 'billing', (trx) => trx.selectFrom(table).select('org_id').execute());
        expect({ table, rows }).toEqual({ table, rows: [] });
      }
      expect(await closeLot(db, { orgId: ORG, lotId: lot?.id ?? '', reason: 'refund', now: NOW })).toBe(0);
    });
    await expect(inOrg(OTHER, (db) => grantCredits(db, grant({ sourceKey: 'forged' })))).rejects.toThrow(
      'row-level security',
    );
  });
});
