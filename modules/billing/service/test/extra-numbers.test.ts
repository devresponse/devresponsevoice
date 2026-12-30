// Phone numbers bought beside a tier (docs/design/billing-design.md, section 2: CA$3 a month each), through
// the API and the jobs, with the contracts' fake payment provider behind them.

import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { Catalog, catalog } from '../src/catalog/catalog.ts';
import { chargeOf, nextTerms } from '../src/payments/subscriptions.ts';
import { accountSeed, clearLimits, ensureOrg, managedFor, seedAccount } from './helpers.ts';
import {
  type Answer,
  type CreateProvider,
  DAY_MS,
  type Json,
  OPERATOR,
  ORG,
  OTHER,
  PRO,
  Shop,
  STARTER,
  STARTER_YEAR,
} from './payments-helpers.ts';

const database = useTestDatabase();
const NUMBER = 'extra-number-month-cad@1';
let shop: Shop;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  openShop();
});

function openShop(create?: CreateProvider): void {
  shop = new Shop(database, create);
  shop.staff();
}

const set = (quantity: number, token = 'owner'): Promise<Answer> =>
  shop.call('PUT', '/v1/billing/extra-numbers', token, { quantity });
const preview = async (quantity: number): Promise<Json> =>
  (await shop.call('GET', `/v1/billing/extra-numbers?quantity=${quantity}`, 'owner')).body;
const account = async (): Promise<Json> => (await shop.call('GET', '/v1/billing/account', 'owner')).body;
const plan = async (): Promise<Json> => (await account()).subscription as Json;
const allowed = async (): Promise<unknown> => ((await account()).limits as Json).phone_numbers;
const lines = async () => (await shop.atProvider()).lines;
const invoice = async (): Promise<Json | undefined> =>
  ((await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[])[0];
const detail = (answer: Answer) => [answer.status, answer.body.detail];
/** Whether the organization may have this many numbers, as `POST /v1/numbers` asks. */
const room = (wanted: number): Promise<string> =>
  withOrg(database.db, ORG, async (tx) => {
    try {
      await shop.h.limits.requireRoom(tx, 'phone_numbers', wanted);
      return 'yes';
    } catch (error) {
      return (error as Error).message;
    }
  });

describe('more phone numbers', () => {
  it('are charged at once for the paid month, and renew with the plan', async () => {
    await shop.bought(STARTER);
    expect(await allowed()).toBe(1);
    expect(await room(2)).toBe('The Starter plan allows 1 phone number. Add one under Plan and billing first.');
    shop.h.clock.advance(20 * DAY_MS);
    expect(await preview(2)).toEqual({
      quantity: 2,
      when: 'now',
      starts_at: null,
      amount: { amount_minor: 600, currency: 'CAD' },
      each: { amount_minor: 300, currency: 'CAD' },
    });
    const answer = await set(2);
    expect(answer.status).toBe(200);
    expect(answer.body.url).toBeNull();
    expect(answer.body.order).toMatchObject({
      kind: 'extra_number',
      item: NUMBER,
      status: 'paid',
      amount: { amount_minor: 600 },
    });
    expect(await allowed()).toBe(3);
    expect(await room(3)).toBe('yes');
    expect(await plan()).toMatchObject({
      extra_numbers: 2,
      next_extra_numbers: null,
      next_amount: { amount_minor: 4_300 },
      renews_at: '2027-01-09T15:00:00.000Z',
    });
    expect(await invoice()).toMatchObject({ kind: 'extra_number', description: '2 extra phone numbers' });
    expect(await lines()).toEqual([
      { itemId: STARTER, quantity: 1 },
      { itemId: NUMBER, quantity: 2 },
    ]);
    // The provider's own news of it changes nothing, and asking for the same again charges nothing.
    await shop.deliver();
    expect((await set(2)).body.order).toBeNull();
    await shop.renews();
    expect(await invoice()).toMatchObject({ kind: 'renewal', amount: { amount_minor: 4_300 } });
    expect(await allowed()).toBe(3);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('are charged for the months left on a yearly plan, and for the year after', async () => {
    await shop.bought(STARTER_YEAR);
    // In the ninth month: four are left.
    shop.h.clock.set('2027-08-20T12:00:00Z');
    await shop.sweep();
    expect(await preview(1)).toMatchObject({ amount: { amount_minor: 1_200 }, each: { amount_minor: 3_600 } });
    expect((await set(1)).body.order).toMatchObject({ status: 'paid', amount: { amount_minor: 1_200 } });
    expect(await plan()).toMatchObject({ next_amount: { amount_minor: 40_600 } });
    expect(await lines()).toEqual([
      { itemId: STARTER_YEAR, quantity: 1 },
      { itemId: `${NUMBER}:year`, quantity: 1 },
    ]);
  });

  it('stay with the plan when it goes up', async () => {
    await shop.bought(STARTER);
    await set(1);
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: PRO });
    expect(await allowed()).toBe(2);
    expect(await plan()).toMatchObject({ extra_numbers: 1, next_amount: { amount_minor: 9_000 } });
    await shop.renews();
    expect(await allowed()).toBe(2);
  });

  it('wait for the card its bank refused, for a day', async () => {
    await shop.bought(STARTER);
    await shop.driver.cards('confirm');
    const answer = await set(1);
    expect(answer.body.order).toMatchObject({ status: 'failed' });
    expect(await allowed()).toBe(1);
    // A newer choice takes its place, so only that one can be paid.
    const newer = await set(2);
    expect((await shop.call('GET', `/v1/billing/orders/${(answer.body.order as Json).id}`, 'owner')).body.status).toBe(
      'canceled',
    );
    await shop.driver.payCharge(String(newer.body.url).split('/').at(-1) ?? '');
    await shop.deliver();
    expect(await allowed()).toBe(3);
  });

  it('are carried out once when the answer was lost', async () => {
    await shop.bought(STARTER);
    await shop.driver.failNext('unavailable');
    expect((await set(1)).status).toBe(503);
    expect((await set(1)).status).toBe(409);
    shop.h.clock.advance(20 * 60_000);
    await shop.sweep();
    expect(await allowed()).toBe(1);
    expect((await set(1)).status).toBe(200);
    expect(await allowed()).toBe(2);
  });

  it('keep the price they were sold at', async () => {
    await shop.bought(STARTER);
    await set(1);
    const { file } = catalog;
    const newer = new Catalog({
      ...file,
      extra_numbers: [
        ...file.extra_numbers.map((price) => ({ ...price, on_sale: false })),
        ...file.extra_numbers.map((price) => ({ ...price, version: 2, amount_minor: 500 })),
      ],
    });
    const row = await shop.subscription();
    const { amount } = await shop.read(ORG, (db) => chargeOf(db, newer, row, nextTerms(row)));
    expect(amount.amountMinor).toBe(4_000);
  });
});

describe('fewer phone numbers', () => {
  it('start with the next payment, and can be undone until then', async () => {
    await shop.bought(STARTER);
    await set(3);
    expect(await preview(1)).toMatchObject({
      when: 'renewal',
      starts_at: '2027-01-09T15:00:00.000Z',
      amount: { amount_minor: 0 },
    });
    const answer = await set(1);
    expect(answer.body.order).toBeNull();
    expect(await allowed()).toBe(4);
    expect(await plan()).toMatchObject({
      extra_numbers: 3,
      next_extra_numbers: 1,
      next_amount: { amount_minor: 4_000 },
    });
    expect((await lines()).at(-1)).toEqual({ itemId: NUMBER, quantity: 1 });
    await set(3);
    expect(await plan()).toMatchObject({ next_extra_numbers: null, next_amount: { amount_minor: 4_600 } });
    await set(0);
    await shop.renews();
    expect(await allowed()).toBe(1);
    expect(await plan()).toMatchObject({ extra_numbers: 0, next_extra_numbers: null });
    expect(await lines()).toEqual([{ itemId: STARTER, quantity: 1 }]);
  });
});

describe('extra phone numbers and the plan', () => {
  it('end together', async () => {
    await shop.bought(STARTER);
    await set(1);
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    expect(detail(await set(2))).toEqual([
      409,
      'This plan is canceled. Choose it again first, then change its phone numbers.',
    ]);
    expect(await allowed()).toBe(2);
    shop.h.clock.advance(32 * DAY_MS);
    await shop.sweep();
    expect(await shop.seen()).toEqual(['free', 'free', 'plan 300']);
    expect(await allowed()).toBe(0);
    // A later plan starts without them.
    await shop.bought(STARTER);
    expect(await allowed()).toBe(1);
  });

  it('are kept while a payment is late, and gone after a week', async () => {
    await shop.bought(STARTER);
    await set(1);
    await shop.driver.cards('card');
    await shop.renews();
    expect(await allowed()).toBe(2);
    shop.h.clock.advance(8 * DAY_MS);
    await shop.sweep();
    expect(await allowed()).toBe(0);
  });

  it('are kept for 30 days once nothing pays for them, or 14 when nothing ever did', async () => {
    const keepDays = () => withOrg(database.db, ORG, (tx) => shop.h.limits.numberKeepDays(tx));
    expect(await keepDays()).toBe(14);
    await shop.bought(STARTER);
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    shop.h.clock.advance(32 * DAY_MS);
    await shop.sweep();
    expect(await keepDays()).toBe(30);
  });

  it('need a paid plan, a person who may buy, and a number we sell', async () => {
    expect(detail(await set(1))).toEqual([
      409,
      'This organization has no paid plan to change. Buy one with the checkout.',
    ]);
    await shop.bought(STARTER);
    expect((await set(1, 'reader')).status).toBe(403);
    expect(detail(await set(21))).toEqual([
      422,
      'A plan can have up to 20 extra phone numbers. Ask DevResponse for more.',
    ]);
    expect((await set(-1)).status).toBe(422);
    expect((await set(1.5)).status).toBe(422);
  });

  it('are not offered on terms an operator agreed', async () => {
    await seedAccount(database, ORG, accountSeed({ state: 'managed', managed: managedFor(500) }));
    expect(await room(1_000)).toMatch(/ask DevResponse for more/);
  });
});
