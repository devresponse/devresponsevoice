// Charges to a card on file that break off halfway, and requests that the provider refuses each time: nobody
// is charged twice, nobody has a tier that nothing is paid for, nobody is stuck, and an operator hears of it.

import { type ChargeRequest, VendorError, type VendorFailureKind } from '@devresponse/voice-contracts';
import type { FakeBillingProvider } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { paymentsStuckJob, topUpsJob } from '../src/jobs.ts';
import { lookAt } from '../src/payments/settle.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import {
  type CreateProvider,
  DAY_MS,
  fakeProvider,
  HOUR_MS,
  OPERATOR,
  ORG,
  OTHER,
  PACK,
  PRO,
  Shop,
  STARTER,
} from './payments-helpers.ts';

const MINUTE_MS = 60_000;
const database = useTestDatabase();
let shop: Shop;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  openShop();
});

function openShop(create?: CreateProvider, other?: CreateProvider): void {
  shop = new Shop(database, create, other);
  shop.staff();
}

/** A provider that renews nothing: our jobs do. */
const plainProvider: CreateProvider = (now) => fakeProvider({ id: 'authorizenet', now });

const fake = () => shop.driver as FakeBillingProvider;
const post = (path: string, body?: unknown, token = 'owner') => shop.call('POST', path, token, body);
const orders = (kind: string) =>
  shop.read(ORG, (db) =>
    db.selectFrom('billing.orders').selectAll().where('kind', '=', kind).orderBy('created_at').orderBy('id').execute(),
  );
const became = async (kind: string) => (await orders(kind)).map((order) => [order.status, order.reason]);
const invoices = (kind: string) =>
  shop.read(ORG, async (db) =>
    (await db.selectFrom('billing.invoices').selectAll().where('kind', '=', kind).orderBy('issued_at').execute()).map(
      (row) => [row.status, Number(row.amount_minor)],
    ),
  );
const alerts = () => shop.logs.filter((line) => line.alert === 'billing');

/** Time passes, with the sweeps and the provider's messages of that time. */
async function pass(ms: number, step = MINUTE_MS): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    shop.h.clock.advance(Math.min(step, left));
    await shop.sweep();
    await shop.deliver();
  }
}

/** To just after the end of the paid period, and the jobs run once. */
async function due(): Promise<void> {
  const { period_end } = await shop.subscription();
  shop.h.clock.set(new Date(period_end.getTime() + 1_000));
  await shop.sweep();
}

/** From now on the provider refuses to charge at all, until this is called with null. */
function refuseCharges(kind: VendorFailureKind | null, provider = shop.provider): void {
  const kept = provider as { charge: (request: ChargeRequest) => unknown; realCharge?: unknown };
  kept.realCharge ??= provider.charge.bind(provider);
  kept.charge = (request) => {
    if (kind === null) return (kept.realCharge as typeof kept.charge)(request);
    return Promise.reject(new VendorError({ kind, adapter: provider.id, message: 'it is refused' }));
  };
}

/** What the hourly look tells an operator, if anything. */
async function stuck(): Promise<Record<string, unknown>> {
  const before = shop.logs.length;
  await shop.run(paymentsStuckJob);
  const line = shop.logs.slice(before).find(({ msg }) => String(msg).startsWith('payments wait'));
  return line ?? {};
}

describe('a charge that breaks off halfway', () => {
  async function toppedUp(): Promise<void> {
    await shop.bought(STARTER);
    const setting = { enabled: true, pack: PACK, below_credits: 200, month_max_minor: 6_000 };
    expect((await shop.call('PUT', '/v1/billing/auto-top-up', 'owner', setting)).status).toBe(200);
    await shop.leaveCredits(100);
  }

  it('is given up, and the credits are bought once', async () => {
    await toppedUp();
    fake().breakOff();
    await pass(5 * MINUTE_MS);
    expect(await became('top_up')).toEqual([['open', null]]);
    await pass(HOUR_MS);
    expect(await became('top_up')).toEqual([
      ['canceled', 'never_charged'],
      ['paid', null],
    ]);
    expect(await invoices('top_up')).toEqual([['paid', 2_000]]);
  });

  for (const [name, mine] of [
    ['at a provider that renews nothing', true],
    ['at the provider a plan moved to', false],
  ] as const) {
    it(`never renews a plan for nothing ${name}`, async () => {
      openShop(plainProvider, mine ? undefined : (now) => fakeProvider({ id: 'stripe', now }));
      await shop.bought(PRO);
      let holds = fake();
      if (!mine) {
        shop.sellAt(shop.other?.provider);
        holds = shop.other?.driver as FakeBillingProvider;
        const leave = { provider: 'authorizenet', reason: 'It closes.' };
        expect((await post('/v1/ops/billing/provider/leave', leave, 'operator')).status).toBe(200);
        expect((await post('/v1/billing/portal')).status).toBe(200);
        holds.pay((await orders('move')).at(-1)?.checkout_id ?? '');
        await shop.deliver();
        expect((await shop.subscription()).provider).toBe('stripe');
      }
      const before = await shop.subscription();
      holds.breakOff();
      await due();
      // The provider tells of the charge that was begun, as of any other.
      await shop.deliver();
      await pass(10 * MINUTE_MS);
      expect((await shop.subscription()).period_end).toEqual(before.period_end);
      expect(await became('renewal')).toEqual([['open', null]]);
      await pass(2 * HOUR_MS);
      expect(await became('renewal')).toEqual([
        ['canceled', 'never_charged'],
        ['paid', null],
      ]);
      expect(await invoices('renewal')).toEqual([['paid', 8_700]]);
      expect((await shop.subscription()).period_end > before.period_end).toBe(true);
    });
  }

  it('can be dropped at once by the next choice', async () => {
    await shop.bought(STARTER);
    fake().breakOff();
    expect((await post('/v1/billing/change-plan', { price: PRO })).status).toBe(503);
    shop.h.clock.advance(1_000);
    expect((await post('/v1/billing/change-plan', { price: PRO })).status).toBe(200);
    expect(await became('upgrade')).toEqual([
      ['canceled', 'replaced'],
      ['paid', null],
    ]);
    expect((await shop.seen()).slice(0, 2)).toEqual(['active', 'pro']);
  });

  it('is told to an operator when it stays', async () => {
    await toppedUp();
    fake().breakOff();
    await pass(MINUTE_MS);
    const real = shop.provider.read.bind(shop.provider);
    shop.provider.read = () =>
      Promise.reject(new VendorError({ kind: 'unavailable', adapter: 'stripe', message: 'no answer' }));
    await pass(2 * HOUR_MS, 5 * MINUTE_MS);
    expect(await stuck()).toMatchObject({ orders: 1 });
    shop.provider.read = real;
    await pass(HOUR_MS);
    expect(await stuck()).toEqual({});
  });
});

describe('an upgrade that can’t be given up now', () => {
  /** The card is refused, and then the provider fails whenever the charge is to be given up. */
  async function refusedUpgrade(): Promise<{ chargeId: string; recover: () => void }> {
    await shop.bought(STARTER);
    fake().cards('card');
    expect((await post('/v1/billing/change-plan', { price: PRO })).status).toBe(200);
    fake().cards('paid');
    const real = shop.provider.giveUp.bind(shop.provider);
    shop.provider.giveUp = () =>
      Promise.reject(new VendorError({ kind: 'invalid_request', adapter: 'stripe', message: 'it is refused' }));
    const chargeId = (await orders('upgrade'))[0]?.charge_id ?? '';
    return { chargeId, recover: () => Object.assign(shop.provider, { giveUp: real }) };
  }

  it('keeps nobody from canceling, and is given up later', async () => {
    const { recover } = await refusedUpgrade();
    expect((await post('/v1/billing/cancel')).status).toBe(200);
    expect((await shop.seen())[0]).toBe('canceled');
    expect((await shop.atProvider()).cancels).toBe(true);
    await pass(2 * HOUR_MS, 10 * MINUTE_MS);
    expect(await stuck()).toMatchObject({ orders: 1 });
    recover();
    await pass(HOUR_MS);
    expect(await became('upgrade')).toEqual([['canceled', 'replaced']]);
  });

  it('paid after the cancellation, it needs an operator and changes nothing', async () => {
    const { chargeId } = await refusedUpgrade();
    expect((await post('/v1/billing/cancel')).status).toBe(200);
    fake().payCharge(chargeId);
    await shop.deliver();
    expect(await became('upgrade')).toEqual([['review', 'changed_meanwhile']]);
    expect((await shop.seen()).slice(0, 2)).toEqual(['canceled', 'starter']);
  });
});

describe('a renewal the provider refuses each time', () => {
  beforeEach(() => openShop(plainProvider));

  it('is told to an operator at once, is late after a day, and ends after a month', async () => {
    await shop.bought(PRO);
    refuseCharges('invalid_request');
    await due();
    expect(alerts()).toMatchObject([{ msg: "a renewal can't be charged", org_id: ORG }]);
    await pass(20 * HOUR_MS, HOUR_MS);
    expect((await shop.subscription()).status).toBe('active');
    expect(await stuck()).toMatchObject({ renewals: 1 });
    await pass(6 * HOUR_MS, HOUR_MS);
    expect((await shop.subscription()).status).toBe('late');
    expect((await shop.seen())[0]).toBe('past_due');
    expect((await shop.mails()).at(-1)).toContain('payment');
    await pass(7 * DAY_MS, 6 * HOUR_MS);
    expect((await shop.seen()).slice(0, 2)).toEqual(['free', 'free']);
    await pass(24 * DAY_MS, 6 * HOUR_MS);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'unpaid' });
  });

  it('goes on as before once the provider takes it', async () => {
    await shop.bought(PRO);
    refuseCharges('invalid_request');
    await due();
    await pass(30 * HOUR_MS, HOUR_MS);
    refuseCharges(null);
    await pass(DAY_MS, HOUR_MS);
    expect((await shop.subscription()).status).toBe('active');
    expect((await shop.seen()).slice(0, 2)).toEqual(['active', 'pro']);
    expect(await invoices('renewal')).toEqual([['paid', 8_700]]);
  });

  it('is nobody’s late payment while the provider is down or our keys are wrong', async () => {
    await shop.bought(PRO);
    refuseCharges('auth');
    await due();
    await pass(3 * DAY_MS, HOUR_MS);
    expect((await shop.subscription()).status).toBe('active');
    expect(await stuck()).toMatchObject({ renewals: 1 });
  });

  it('asks for the card again when somebody deleted the customer there', async () => {
    await shop.bought(PRO);
    const real = shop.provider.saveCustomer.bind(shop.provider);
    const { customer_id: gone } = await shop.read(ORG, (db) =>
      db.selectFrom('billing.provider_customers').selectAll().executeTakeFirstOrThrow(),
    );
    shop.provider.saveCustomer = (input) =>
      input.customerId === gone
        ? Promise.reject(new VendorError({ kind: 'not_found', adapter: 'authorizenet', message: 'no such customer' }))
        : real(input);
    await due();
    expect((await shop.subscription()).status).toBe('late');
    const { customer_id: next } = await shop.read(ORG, (db) =>
      db.selectFrom('billing.provider_customers').selectAll().executeTakeFirstOrThrow(),
    );
    expect(next).not.toBe(gone);
    expect((await post('/v1/billing/portal')).body.url).toContain(next);
  });

  it('paid with another amount than ours is no renewal, and needs an operator', async () => {
    await shop.bought(PRO);
    const before = await shop.subscription();
    fake().breakOff();
    await due();
    const [order] = await orders('renewal');
    const real = shop.provider.read.bind(shop.provider);
    shop.provider.read = async (ref) => {
      const record = await real(ref);
      if (record?.kind !== 'charge' || record.orderId !== order?.id) return record;
      const nothing = { amountMinor: 0, currency: 'CAD' };
      return { ...record, status: 'paid', amount: nothing, tax: nothing, paidAt: shop.h.clock.now() };
    };
    const charges = await shop.provider.charges(before.period_end, new Date(before.period_end.getTime() + DAY_MS));
    await lookAt(shop.deps, shop.deps.adapters.adapterFor('payments') as never, {
      kind: 'charge',
      id: charges[0]?.id ?? '',
    });
    expect(await became('renewal')).toEqual([['review', 'another_amount']]);
    expect((await shop.subscription()).period_end).toEqual(before.period_end);
    expect(alerts().at(-1)).toMatchObject({ reason: 'another_amount' });
  });
});

describe('an automatic top-up the provider refuses each time', () => {
  it('goes off after three tries, as for a refused card', async () => {
    await shop.bought(STARTER);
    const setting = { enabled: true, pack: PACK, below_credits: 200, month_max_minor: 6_000 };
    expect((await shop.call('PUT', '/v1/billing/auto-top-up', 'owner', setting)).status).toBe(200);
    await shop.leaveCredits(100);
    refuseCharges('invalid_request');
    await shop.run(topUpsJob);
    await pass(2 * DAY_MS, 10 * MINUTE_MS);
    expect(await became('top_up')).toEqual(Array.from({ length: 3 }, () => ['canceled', 'never_charged']));
    expect((await shop.call('GET', '/v1/billing/account', 'owner')).body.auto_top_up).toMatchObject({
      enabled: false,
      stopped: 'card',
    });
  });
});
