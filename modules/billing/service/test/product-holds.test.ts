// Credits another product takes from a business's account for its own AI work (contracts Q287;
// QUESTIONS.md Q33): held, charged for what the work cost, given back, never past what is there, and
// only by the product that enrolled the business.

import type { OrgId } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { creditBalance, unbalancedLots } from '../src/credits/ledger.ts';
import { EnrolmentService } from '../src/enrolments.ts';
import { ledgerPage } from '../src/history.ts';
import { ProductHoldService } from '../src/product-holds.ts';
import { scoped } from '../src/tables.ts';
import { accountSeed, clearLimits, ensureOrg, type Harness, harness, managedFor, seedAccount } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_hold_a';
const OTHER = 'org_hold_b';
const PRODUCT = 'org_directory';
const STRANGER = 'org_another_product';

let h: Harness;
let holds: ProductHoldService;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  h = harness();
  h.clock.set('2026-12-01T12:00:00Z');
  holds = new ProductHoldService({ db: database.db, limits: h.limits });
  // 100 credits.
  await seedAccount(database, ORG, accountSeed());
  await enrol(ORG);
});

const enrol = (org: OrgId) =>
  new EnrolmentService({ db: database.db, limits: h.limits }).enrol(org, {
    productOrgId: PRODUCT,
    business: `biz_${org}`,
    version: 1,
    claimFinalAt: null,
  });
const hold = (credits: number, changes: { product?: OrgId; org?: OrgId; seconds?: number } = {}) =>
  holds.hold(changes.org ?? ORG, {
    productOrgId: changes.product ?? PRODUCT,
    milli: credits * 1_000,
    purpose: 'Page text in French',
    seconds: changes.seconds ?? 900,
  });
const settle = (id: string, credits: number, product: OrgId = PRODUCT) =>
  holds.settle(id, { productOrgId: product, milli: credits * 1_000 });
const release = (id: string, product: OrgId = PRODUCT) => holds.release(id, { productOrgId: product });
/** What is there and what of it is held, in credits. */
const balance = () =>
  withOrg(database.db, ORG, (tx) =>
    scoped(tx, async (db) => {
      const { remaining, held } = await creditBalance(db, ORG, h.clock.now());
      return [remaining / 1_000, held / 1_000];
    }),
  );
async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return 'none';
}

describe("a product's work", () => {
  it('holds credits, takes what it cost, and gives the rest back', async () => {
    const held = await hold(5);
    expect(held).toMatchObject({ orgId: ORG, status: 'held', milli: 5_000, chargedMilli: null });
    expect(held.expiresAt.toISOString()).toBe('2026-12-01T12:15:00.000Z');
    expect(await balance()).toEqual([100, 5]);
    expect(await settle(held.id, 3.25)).toMatchObject({ status: 'settled', milli: 5_000, chargedMilli: 3_250 });
    expect(await balance()).toEqual([96.75, 0]);

    // The business reads what it was for, and the month counts it.
    const { lines } = await withOrg(database.db, ORG, (tx) => ledgerPage(tx, { limit: 10, type: 'use' }));
    expect(lines.map(({ credits, use }) => ({ credits, use }))).toEqual([
      {
        credits: -3.25,
        use: {
          kind: 'product_work',
          quantity: 1,
          source: { module: 'billing', id: held.id },
          free: null,
          note: 'Page text in French',
          uncharged_credits: 0,
        },
      },
    ]);
    expect((await withOrg(database.db, ORG, (tx) => h.limits.snapshot(tx))).month.usedMilli).toBe(3_250);
    expect(await withPlatform(database.db, (tx) => scoped(tx, unbalancedLots))).toEqual([]);
  });

  it('gives all of it back when the work did not happen', async () => {
    const { id } = await hold(5);
    expect((await release(id)).status).toBe('released');
    expect((await release(id)).status).toBe('released');
    expect(await balance()).toEqual([100, 0]);
    expect(await refusal(settle(id, 1))).toBe('conflict');
  });

  it('is charged once, however often it is said', async () => {
    const { id } = await hold(5);
    await Promise.all([settle(id, 2), settle(id, 2), settle(id, 2)]);
    expect(await balance()).toEqual([98, 0]);
    expect(await refusal(settle(id, 3))).toBe('conflict');
    expect(await refusal(release(id))).toBe('conflict');
    expect(await balance()).toEqual([98, 0]);
  });

  it('never takes more than was held', async () => {
    const { id } = await hold(5);
    expect(await refusal(settle(id, 5.001))).toBe('invalid_input');
    expect(await balance()).toEqual([100, 5]);
  });

  it('gets nothing when less is left, also with several at once', async () => {
    expect(await refusal(hold(101))).toBe('conflict');
    const answers = await Promise.all([hold(40), hold(40), hold(40)].map(refusal));
    expect(answers.sort()).toEqual(['conflict', 'none', 'none']);
    expect(await balance()).toEqual([100, 80]);
  });

  it('gives the credits back by itself when nobody says how it ended, and a late word still counts', async () => {
    const { id } = await hold(60, { seconds: 60 });
    h.clock.advance(61_000);
    expect(await balance()).toEqual([100, 0]);
    // Another piece of work took most of them meanwhile.
    const second = await hold(70);
    await settle(second.id, 70);
    expect(await settle(id, 50)).toMatchObject({ status: 'settled', chargedMilli: 30_000 });
    expect(await balance()).toEqual([0, 0]);
  });
});

describe('who may charge a business', () => {
  it('is the product that enrolled it, and no other', async () => {
    await seedAccount(database, OTHER, accountSeed({ state: 'managed', managed: managedFor(500) }));
    expect(await refusal(hold(1, { product: STRANGER }))).toBe('not_found');
    expect(await refusal(hold(1, { org: OTHER }))).toBe('not_found');
    const { id } = await hold(5);
    expect(await refusal(settle(id, 1, STRANGER))).toBe('not_found');
    expect(await refusal(release(id, STRANGER))).toBe('not_found');
    expect(await balance()).toEqual([100, 5]);
  });

  it('stops for new work once the business left or is suspended, and lets running work end', async () => {
    const [first, second] = [await hold(5), await hold(5)];
    await seedAccount(database, ORG, accountSeed({ suspended: true }));
    expect(await refusal(hold(1))).toBe('not_allowed');
    expect((await settle(first.id, 5)).chargedMilli).toBe(5_000);
    await seedAccount(database, ORG, accountSeed());
    await new EnrolmentService({ db: database.db, limits: h.limits }).end(ORG, PRODUCT);
    expect(await refusal(hold(1))).toBe('not_found');
    expect((await release(second.id)).status).toBe('released');
  });
});
