// What each organization brings and costs in a month (GET /v1/ops/billing/margins), with made-up costs:
// payments spread over their period, refunds, uses on our accounts and on the customer's, and numbers.

import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { UNIT_COST_NAMES, type UnitCosts } from '../src/env.ts';
import { useUnitCosts } from '../src/margins.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import { type Json, OPERATOR, ORG, OTHER, PACK, Shop, STARTER, STARTER_YEAR } from './payments-helpers.ts';

const database = useTestDatabase();
let shop: Shop;

const FREE = Object.fromEntries(UNIT_COST_NAMES.map((name) => [name, 0])) as UnitCosts;
const costs = (some: Partial<UnitCosts>) => useUnitCosts(shop.services, { ...FREE, ...some });

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  shop = new Shop(database);
  shop.staff();
});

const answer = (cycle?: string) =>
  shop.call('GET', `/v1/ops/billing/margins${cycle === undefined ? '' : `?cycle=${cycle}`}`, 'operator');
/** Each organization's revenue, cost and margin, in cents. */
const margins = async (cycle?: string): Promise<Record<string, number[]>> => {
  const { orgs } = (await answer(cycle)).body as { orgs: Array<Record<string, Json>> };
  return Object.fromEntries(
    orgs.map((row) => [row.org_id, ['revenue', 'cost', 'margin'].map((name) => Number(row[name]?.amount_minor))]),
  );
};
const at = (iso: string) => shop.h.clock.set(iso);

const count = (orgId: string, id: string, billedSeconds: number, paidBy: 'deployment' | 'org' = 'deployment') =>
  withOrg(database.db, orgId, (tx) =>
    shop.h.limits.countCall(tx, {
      callId: id,
      direction: 'inbound',
      vendor: 'fake',
      paidBy,
      answered: true,
      rejected: false,
      billedSeconds,
      transfersConnected: 1,
    }),
  );
const texts = (orgId: string, id: string, quantity: number) =>
  withOrg(database.db, orgId, (tx) =>
    shop.h.limits.countUse(tx, {
      kind: 'text_received',
      source: { module: 'sms', id },
      quantity,
      vendor: 'fake',
      paidBy: 'deployment',
    }),
  );
const number = (orgId: string, id: string, credential: string, from: string, until: string | null) =>
  withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', (db) =>
      db
        .insertInto('core.phone_numbers')
        .values({
          id,
          org_id: orgId,
          e164: `+1514555${id.slice(-4)}`,
          carrier: 'fake',
          carrier_number_id: id,
          credential_id: credential,
          created_at: new Date(from),
          released_at: until === null ? null : new Date(until),
        })
        .execute(),
    ),
  );

describe('the margins', () => {
  it('are not known without our costs, and are for operators', async () => {
    const unknown = await answer();
    expect([unknown.status, unknown.body.detail]).toEqual([
      503,
      "BILLING_UNIT_COSTS isn't set on this server, so our costs aren't known.",
    ]);
    costs({});
    expect((await answer()).body).toEqual({ cycle: '2026-12-01', orgs: [] });
    expect((await answer('2026-12-09')).status).toBe(422);
    expect((await shop.call('GET', '/v1/ops/billing/margins', 'owner')).status).toBe(403);
  });

  it('spread a payment over the days it is for, and take a pack where it was paid', async () => {
    costs({ payment_percent: 3, payment_fixed: 30 });
    await shop.bought(STARTER);
    await shop.bought(PACK);
    at('2027-01-01T00:00:00Z');
    const december = (await margins('2026-12-01'))[ORG] ?? [];
    at('2027-02-01T00:00:00Z');
    const january = (await margins('2027-01-01'))[ORG] ?? [];
    // CA$37 over 31 days from December 9 at 15:00, so 22 days and 9 hours of them in December, and CA$20
    // on the day. The provider keeps 3% of each with its tax, and 30 cents.
    expect([december[0], january[0]]).toEqual([2_000 + 2_671, 1_029]);
    expect([december[1], january[1]]).toEqual([193 + 60, 0]);
    // Half of the pack was paid back, with its tax. The fee stays.
    // Both were paid at the same moment, so the list's order doesn't tell which is the pack.
    const invoices = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    const pack = invoices.find((invoice) => invoice.kind === 'pack');
    await shop.read(ORG, (db) =>
      db.updateTable('billing.invoices').set({ refunded_minor: 1_130 }).where('id', '=', String(pack?.id)).execute(),
    );
    expect((await margins('2026-12-01'))[ORG]).toEqual([1_000 + 2_671, 253, 3_418]);
  });

  it('count a month of a year paid at once, and the running month up to now', async () => {
    costs({});
    await shop.bought(STARTER_YEAR);
    at('2027-06-16T00:00:00Z');
    expect((await margins('2027-04-01'))[ORG]?.[0]).toBe(3_041);
    expect((await margins())[ORG]?.[0]).toBe(1_521);
  });

  it('charge what ran on our accounts, and show the organization that costs most first', async () => {
    costs({ voice_in_minute: 5, transfer: 7, text_received: 2 });
    await count(ORG, 'call_1', 90);
    await count(ORG, 'call_own', 600, 'org');
    await texts(ORG, 'sms_1', 3);
    await count(OTHER, 'call_2', 6_000);
    at('2026-12-09T15:01:00Z');
    const { orgs } = (await answer()).body as { orgs: Json[] };
    expect(orgs.map((row) => [row.org_id, row.org_name])).toEqual([
      [OTHER, `Test ${OTHER}`],
      [ORG, `Test ${ORG}`],
    ]);
    // A minute and a half, the person it went to, and three segments, to the cent.
    expect(await margins()).toEqual({ [OTHER]: [0, 507, -507], [ORG]: [0, 21, -21] });
  });

  it('charge a phone number for the days we had it, in our own account only', async () => {
    costs({ number_month: 310 });
    await number(ORG, 'num_margin_0001', 'env:twilio', '2026-11-01T00:00:00Z', null);
    await number(ORG, 'num_margin_0002', 'env:twilio', '2026-12-11T00:00:00Z', '2026-12-21T00:00:00Z');
    await number(ORG, 'num_margin_0003', 'cred_own', '2026-11-01T00:00:00Z', null);
    at('2027-01-05T00:00:00Z');
    expect((await margins('2026-12-01'))[ORG]).toEqual([0, 410, -410]);
    expect((await margins('2026-10-01'))[ORG]).toBe(undefined);
  });
});
