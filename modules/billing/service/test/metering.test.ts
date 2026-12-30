// What a use leaves behind (docs/design/billing-design.md, sections 3 and 8): its rows in
// billing.usage, the lots it took credits from, and the terms of the tier's version the account bought.

import type { CountableUse, OrgTransaction } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { Catalog, catalog } from '../src/catalog/catalog.ts';
import { grantCredits, unbalancedLots, usableLots } from '../src/credits/ledger.ts';
import { scoped } from '../src/tables.ts';
import { accountSeed, clearLimits, ensureOrg, type Harness, harness, seedAccount } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_metering_a';

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
});

const run = <T>(work: (tx: OrgTransaction) => Promise<T>): Promise<T> => database.driver.inTransaction(ORG, work);

function usageRows() {
  return run((tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.usage')
        .select(['kind', 'quantity', 'source_module', 'source_id', 'vendor', 'paid_by', 'revision'])
        .select(['credits_milli', 'absorbed_milli', 'rate_version', 'free_reason', 'cycle_start'])
        .orderBy('id')
        .execute(),
    ),
  );
}

/** What each usable lot still holds, by its source. */
function lots() {
  return run((tx) =>
    scoped(tx, async (db) =>
      Object.fromEntries((await usableLots(db, ORG, h.clock.now())).map((lot) => [lot.kind, lot.remaining])),
    ),
  );
}

const text = (changes: Partial<CountableUse> = {}): CountableUse => ({
  kind: 'text_sent',
  source: { module: 'sms', id: 'msg_1' },
  quantity: 2,
  paidBy: 'deployment',
  vendor: 'fake-carrier',
  ...changes,
});

const call = {
  callId: 'call_1',
  direction: 'inbound',
  paidBy: 'deployment',
  vendor: 'fake-engine',
  answered: true,
  rejected: false,
  billedSeconds: 61,
  transfersConnected: 1,
} as const;

describe('billing.usage', () => {
  it('has one row per kind for a call, with what each cost and the version of the prices', async () => {
    const seed = accountSeed();
    await seedAccount(database, ORG, seed);
    await run((tx) => h.limits.countCall(tx, call));
    await run((tx) => h.limits.countCall(tx, call));
    const common = {
      source_module: 'calls',
      source_id: 'call_1',
      vendor: 'fake-engine',
      paid_by: 'deployment',
      revision: 1,
      absorbed_milli: '0',
      rate_version: 1,
      free_reason: null,
      cycle_start: seed.cycleStart,
    };
    expect(await usageRows()).toEqual([
      { kind: 'voice_in_seconds', quantity: '61', credits_milli: '10167', ...common },
      { kind: 'transfers', quantity: '1', credits_milli: '2000', ...common },
    ]);
  });

  it('says why a use was free', async () => {
    await seedAccount(database, ORG, accountSeed());
    await run((tx) => h.limits.countCall(tx, { ...call, billedSeconds: 5, transfersConnected: 0 }));
    await run((tx) => h.limits.countUse(tx, text({ paidBy: 'org' })));
    await run((tx) =>
      h.limits.countUse(tx, text({ source: { module: 'code_messages', id: 'c' }, free: 'verification_code' })),
    );
    await run((tx) => h.limits.countUse(tx, text({ kind: 'email', quantity: 1 })));
    const rows = await usageRows();
    expect(rows.map((row) => [row.kind, row.quantity, row.credits_milli, row.rate_version, row.free_reason])).toEqual([
      ['voice_in_seconds', '5', '0', null, 'under_10_seconds'],
      ['sms_segments', '2', '0', null, 'own_account'],
      ['sms_segments', '2', '0', null, 'verification_code'],
      ['emails', '1', '0', null, 'not_priced'],
    ]);
  });

  it('keeps every count of a text: a correction is a row with the difference', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 5_000 }));
    for (const quantity of [2, 3, 3, 0]) await run((tx) => h.limits.countUse(tx, text({ quantity })));
    const rows = await usageRows();
    expect(rows.map((row) => [row.revision, row.quantity, row.credits_milli, row.absorbed_milli])).toEqual([
      [1, '2', '4000', '0'],
      [2, '1', '1000', '1000'],
      [3, '-3', '-5000', '-1000'],
    ]);
    expect(await lots()).toEqual({ plan: 5_000 });
  });
});

describe('lots', () => {
  it('the month’s credits go before a pack’s, and what a text gives back goes where it came from', async () => {
    await seedAccount(database, ORG, accountSeed({ remainingMilli: 3_000 }));
    const now = h.clock.now();
    await run((tx) =>
      scoped(tx, (db) =>
        grantCredits(db, {
          orgId: ORG,
          kind: 'pack',
          milli: 10_000,
          startsAt: now,
          expiresAt: null,
          sourceKey: 'order:1',
          now,
        }),
      ),
    );
    await run((tx) => h.limits.countUse(tx, text({ quantity: 4 })));
    expect(await lots()).toEqual({ pack: 5_000 });
    await run((tx) => h.limits.countUse(tx, text({ quantity: 2 })));
    expect(await lots()).toEqual({ pack: 9_000 });
    await run((tx) => h.limits.countUse(tx, text({ quantity: 0 })));
    expect(await lots()).toEqual({ plan: 3_000, pack: 10_000 });
    expect(await run((tx) => scoped(tx, unbalancedLots))).toEqual([]);
  });

  it('an organization read by many at once for the first time gets its credits once', async () => {
    await ensureOrg(database, ORG);
    const readings = await Promise.all([1, 2, 3, 4].map(() => run((tx) => h.limits.counters(tx))));
    expect(readings.map((counters) => counters.remainingMilli)).toEqual([300_000, 300_000, 300_000, 300_000]);
    expect(readings.map((counters) => counters.includedMilli)).toEqual([300_000, 300_000, 300_000, 300_000]);
  });

  it('unused credits of a month that ended are written off, not lost from the record', async () => {
    await seedAccount(database, ORG, accountSeed({ paidUntil: new Date('2027-01-15T17:00:00Z') }));
    h.clock.set('2026-12-15T17:00:00Z');
    await run((tx) => h.limits.rollCycle(tx));
    expect(await lots()).toEqual({ plan: 6_000_000 });
    const gone = await run((tx) =>
      scoped(tx, (db) =>
        db.selectFrom('billing.credit_entries').select('amount').where('reason', '=', 'expire').execute(),
      ),
    );
    expect(gone).toEqual([{ amount: '-100000' }]);
    expect(await run((tx) => scoped(tx, unbalancedLots))).toEqual([]);
  });
});

describe('tiers', () => {
  it('a customer keeps the version they bought when a new one goes on sale; Free is the one on sale', async () => {
    const file = structuredClone(catalog.file);
    for (const plan of file.plans.filter((item) => item.key === 'pro' || item.key === 'free')) {
      const first = plan.versions[0];
      if (first === undefined) throw new Error('no version');
      first.on_sale = false;
      plan.versions.push({ ...first, version: 2, on_sale: true, credits: 10, prices: [] });
    }
    const next = harness({ catalog: new Catalog(file), clock: h.clock });
    await seedAccount(database, ORG, accountSeed({ paidUntil: new Date('2027-01-15T17:00:00Z') }));
    h.clock.set('2026-12-15T17:00:00Z');
    expect((await run((tx) => next.limits.rollCycle(tx))).includedMilli).toBe(6_000_000);
    await seedAccount(database, ORG, accountSeed({ state: 'free', paidUntil: null }));
    expect((await run((tx) => next.limits.rollCycle(tx))).includedMilli).toBe(10_000);
  });
});
