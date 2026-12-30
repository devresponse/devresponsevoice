// Money that goes back, and what ends a paid plan besides its owner (docs/design/billing-design.md,
// section 5): refunds an operator makes or somebody made at the provider, disputes at the bank, a
// suspended or deleted organization, a business that lost its claim, and a plan an operator ends.

import { type RefundRecord, VendorError } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EnrolmentService } from '../src/enrolments.ts';
import { paymentsStuckJob } from '../src/jobs.ts';
import { settleRefund } from '../src/payments/refunds.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import {
  type Answer,
  type CreateProvider,
  DAY_MS,
  type Json,
  OPERATOR,
  ORG,
  OTHER,
  PACK,
  PRO,
  PRO_YEAR,
  Shop,
  STARTER,
} from './payments-helpers.ts';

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

function openShop(create?: CreateProvider): void {
  shop = new Shop(database, create);
  shop.staff();
}

const seen = () => shop.seen();
const cents = (amount: number) => ({ amount_minor: amount, currency: 'CAD' });
const detail = (answer: Answer) => [answer.status, answer.body.detail];
/** The operator's list of the organization's invoices, newest first. */
const invoices = async (query = `?org_id=${ORG}`): Promise<Json[]> =>
  (await shop.call('GET', `/v1/ops/billing/invoices${query}`, 'operator')).body.items as Json[];
const invoiceOf = async (kind: string): Promise<Json> => {
  const found = (await invoices()).find((one) => one.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} invoice`);
  return found;
};
const refund = (invoice: Json, body: Json = {}): Promise<Answer> =>
  shop.call('POST', `/v1/ops/billing/invoices/${invoice.id}/refund`, 'operator', { reason: 'As agreed', ...body });
const endPlan = (body: Json): Promise<Answer> =>
  shop.call('POST', `/v1/ops/billing/accounts/${ORG}/end-plan`, 'operator', { reason: 'As agreed', ...body });
const alerts = () => shop.logs.filter((line) => line.alert === 'billing').map((line) => line.message ?? line.msg);
/** The pack has this many of its credits left. */
const packLeft = (credits: number) =>
  shop.read(ORG, (db) =>
    db
      .updateTable('billing.credit_lots')
      .set({ remaining: credits * 1_000 })
      .where('kind', '=', 'pack')
      .execute(),
  );
const refunds = () => shop.read(ORG, (db) => db.selectFrom('billing.refunds').selectAll().orderBy('id').execute());
const kitStatus = (status: 'active' | 'suspended' | 'deleted') =>
  withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) =>
      db.updateTable('core.orgs').set({ kit_status: status }).where('id', '=', ORG).execute(),
    ),
  );
const paymentOf = (invoice: Json): string => String(invoice.payment_id);

describe('a refund by an operator', () => {
  it("pays back a pack's unused credits, with their tax, and takes them", async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000', 'pack 1000']);
    await packLeft(600);
    const pack = await invoiceOf('pack');
    expect(pack).toMatchObject({
      org_id: ORG,
      org_name: `Test ${ORG}`,
      provider: shop.provider.id,
      mode: 'test',
      refundable: cents(2_000),
      refund_offer: cents(1_200),
      refunds: [],
      dispute: null,
    });

    const answer = await refund(pack);
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({
      kind: 'unused_credits',
      amount: cents(1_200),
      total: cents(1_356),
      status: 'paid',
      reason: 'As agreed',
      requested_by: 'operator',
    });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    await shop.deliver({ times: 2 });
    const after = await invoiceOf('pack');
    expect(after).toMatchObject({
      status: 'paid',
      refunded: cents(1_356),
      refundable: cents(800),
      refund_offer: cents(0),
      refunds: [answer.body],
    });
    const own = (await shop.call('GET', '/v1/billing/invoices', 'reader')).body.items as Json[];
    expect(own.find((one) => one.kind === 'pack')).toMatchObject({ refunded: cents(1_356) });
    expect(own.every((one) => !('refunds' in one))).toBe(true);

    expect(detail(await refund(pack))).toEqual([
      409,
      'The rules give nothing back: its credits are used, or it was bought more than 90 days ago. Name an amount to pay back anyway.',
    ]);
    expect(detail(await refund(pack, { amount_minor: 801 }))).toEqual([
      422,
      'At most 800 cents of this invoice are left to pay back.',
    ]);
    expect((await refund(pack, { amount_minor: 800 })).body).toMatchObject({ kind: 'amount', total: cents(904) });
    expect(detail(await refund(pack, { amount_minor: 1 }))).toEqual([409, 'All of this invoice went back already.']);
  });

  it('gives an old pack back only when the operator names the amount', async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    shop.h.clock.advance(91 * DAY_MS);
    const pack = await invoiceOf('pack');
    expect(pack).toMatchObject({ refundable: cents(2_000), refund_offer: cents(0) });
    expect((await refund(pack)).status).toBe(409);
    expect((await refund(pack, { amount_minor: 500 })).body).toMatchObject({ kind: 'amount', status: 'paid' });
  });

  it("of a plan's payment needs an amount, and leaves the tier", async () => {
    await shop.bought(PRO);
    const plan = await invoiceOf('plan');
    expect(plan).toMatchObject({ refundable: cents(8_700), refund_offer: null });
    expect(detail(await refund(plan))).toEqual([
      409,
      'Name the amount: only a pack of credits has unused credits to go by.',
    ]);
    expect((await refund(plan, { amount_minor: 2_000 })).body).toMatchObject({ total: cents(2_260), status: 'paid' });
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
  });

  it('holds the credits back until the provider answers, and is paid once', async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    await shop.driver.failNext('unavailable');
    const answer = await refund(await invoiceOf('pack'));
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({ status: 'waiting', total: null, amount: cents(2_000) });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect(await invoiceOf('pack')).toMatchObject({ refunded: cents(0), refundable: cents(0) });
    await shop.sweep();
    expect((await refunds())[0]?.status).toBe('waiting');
    shop.h.clock.advance(61 * 60_000);
    await shop.run(paymentsStuckJob);
    expect(shop.logs.at(-1)).toMatchObject({ alert: 'billing', refunds: 1, review: 0 });
    await shop.sweep();
    await shop.deliver();
    expect(await refunds()).toMatchObject([{ status: 'paid', total_minor: '2260', next_look_at: null }]);
    expect(await invoiceOf('pack')).toMatchObject({ refunded: cents(2_260) });
  });

  it('waits, and pages nobody, while the bank does not have the payment yet', async () => {
    await shop.bought(STARTER);
    const { provider } = shop;
    const pays = provider.refund.bind(provider);
    provider.refund = async () => null;
    const answer = await refund(await invoiceOf('plan'), { amount_minor: 1_000 });
    expect(answer.body).toMatchObject({ status: 'waiting', total: cents(1_130) });
    shop.h.clock.advance(2 * 60 * 60_000);
    await shop.run(paymentsStuckJob);
    expect(alerts()).toEqual([]);
    provider.refund = pays;
    await shop.sweep();
    expect((await refunds())[0]?.status).toBe('waiting');
    shop.h.clock.advance(60 * 60_000);
    await shop.sweep();
    expect(await refunds()).toMatchObject([{ status: 'paid', total_minor: '1130' }]);
    expect(await invoiceOf('plan')).toMatchObject({ refunded: cents(1_130) });
  });

  it('of all of a payment is the same one when the news of it does not name ours', async () => {
    await shop.bought(STARTER);
    const plan = await invoiceOf('plan');
    // The payment was taken back, and the answer that said so was lost.
    const { provider } = shop;
    const pays = provider.refund.bind(provider);
    provider.refund = async (request) => {
      await pays(request);
      throw new VendorError({ kind: 'timeout', adapter: provider.id, message: 'no answer' });
    };
    expect((await refund(plan, { amount_minor: 3_700 })).body).toMatchObject({ status: 'waiting', total: null });
    const read = provider.read.bind(provider);
    provider.read = async (ref) => {
      const record = await read(ref);
      return record?.kind === 'refund' ? { ...record, refundId: null } : record;
    };
    await shop.deliver();
    expect(await refunds()).toMatchObject([{ kind: 'amount', status: 'paid', total_minor: '4181' }]);
    expect(await invoiceOf('plan')).toMatchObject({ refunded: cents(4_181), refundable: cents(0) });
  });

  it('gives the credits free again when the provider refuses', async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    await shop.driver.failNext('invalid_request');
    expect((await refund(await invoiceOf('pack'))).body).toMatchObject({ status: 'failed' });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000', 'pack 1000']);
    expect(alerts()).toEqual(['a refund failed']);
    expect(await invoiceOf('pack')).toMatchObject({ refundable: cents(2_000), refund_offer: cents(2_000) });
  });

  it('can still come back from the bank', async () => {
    await shop.bought(STARTER);
    const plan = await invoiceOf('plan');
    await refund(plan, { amount_minor: 1_000 });
    const [row] = await refunds();
    const record = await shop.provider.read({ kind: 'refund', id: row?.provider_refund_id ?? '' });
    const { mode } = shop.provider;
    if (record?.kind !== 'refund' || mode === null) throw new Error('unreachable');
    const failed: RefundRecord = { ...record, status: 'failed' };
    await settleRefund(shop.deps, shop.deps.adapters.adapterFor('payments') as never, failed);
    expect(await invoiceOf('plan')).toMatchObject({ refunded: cents(0), refundable: cents(3_700) });
    expect(alerts()).toEqual(['a refund failed']);
  });

  it('is only for operators, and only of a payment that is there', async () => {
    await shop.bought(STARTER);
    const plan = await invoiceOf('plan');
    for (const [method, path] of [
      ['GET', '/v1/ops/billing/invoices'],
      ['GET', '/v1/ops/billing/orders'],
      ['POST', `/v1/ops/billing/invoices/${plan.id}/refund`],
      ['POST', `/v1/ops/billing/accounts/${ORG}/end-plan`],
      ['POST', '/v1/ops/billing/orders/order_1/resolve'],
    ] as const) {
      const body = method === 'GET' ? undefined : { reason: 'x', refund: true, amount_minor: 1, decision: 'close' };
      expect([path, (await shop.call(method, path, 'owner', body)).status]).toEqual([path, 403]);
    }
    expect((await refund({ id: 'binv_missing' }, { amount_minor: 1 })).status).toBe(404);
    expect((await refund(plan, { amount_minor: 0 })).status).toBe(422);
    expect(await refunds()).toEqual([]);
  });
});

describe('a refund somebody made at the provider', () => {
  it('is copied once, and takes the credits of a pack', async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    const charge = await shop.read(ORG, (db) =>
      db.selectFrom('billing.invoices').select('charge_id').where('kind', '=', 'pack').executeTakeFirstOrThrow(),
    );
    await shop.provider.refund({
      refundId: 'by-hand',
      chargeId: charge.charge_id,
      amount: { amountMinor: 1_000, currency: 'CAD' },
      tax: null,
      reason: 'by hand',
    });
    await shop.deliver({ times: 2 });
    expect(await refunds()).toMatchObject([
      { kind: 'provider', amount_minor: '1000', total_minor: '1130', status: 'paid', requested_by: null },
    ]);
    expect(await invoiceOf('pack')).toMatchObject({ refunded: cents(1_130), refundable: cents(1_000) });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
  });
});

describe('a dispute', () => {
  it("freezes a pack's credits while the bank decides, and frees them when it is won", async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    await packLeft(700);
    const dispute = await shop.driver.dispute(paymentOf(await invoiceOf('pack')));
    await shop.deliver({ times: 2 });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect(await invoiceOf('pack')).toMatchObject({ dispute: 'open', refundable: cents(0), refund_offer: cents(0) });
    const own = (await shop.call('GET', '/v1/billing/invoices', 'reader')).body.items as Json[];
    expect(own.find((one) => one.kind === 'pack')?.dispute).toBe('open');
    expect(own.find((one) => one.kind === 'plan')?.dispute).toBeNull();
    expect(alerts()).toEqual(['a payment is disputed']);
    expect(detail(await refund(await invoiceOf('pack'), { amount_minor: 1 }))).toEqual([
      409,
      'This payment is disputed: the bank decides about its money.',
    ]);
    expect((await invoices('?dispute=open')).map((one) => one.kind)).toEqual(['pack']);

    await shop.driver.decide(dispute, 'won');
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000', 'pack 700']);
    expect(await invoiceOf('pack')).toMatchObject({ dispute: 'won', refund_offer: cents(1_400) });
    expect(await invoices('?dispute=open')).toEqual([]);
  });

  it('takes the credits when it is lost, and the plan its payment was for', async () => {
    await shop.bought(PRO);
    await shop.bought(PACK);
    const pack = await shop.driver.dispute(paymentOf(await invoiceOf('pack')));
    const plan = await shop.driver.dispute(paymentOf(await invoiceOf('plan')));
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro']);
    await shop.driver.decide(pack, 'lost');
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro']);
    await shop.driver.decide(plan, 'lost');
    await shop.deliver({ times: 2 });
    // This month's credits are gone; Free's come with the next one.
    expect(await seen()).toEqual(['free', 'free']);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'disputed' });
    expect((await shop.atProvider()).status).toBe('ended');
    expect(await invoiceOf('plan')).toMatchObject({ dispute: 'lost', refundable: cents(0) });
    shop.h.clock.advance(32 * DAY_MS);
    await shop.sweep();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
  });

  it('about an older period leaves the plan', async () => {
    await shop.bought(STARTER);
    const first = await invoiceOf('plan');
    await shop.renews();
    const before = await seen();
    const dispute = await shop.driver.dispute(paymentOf(first));
    await shop.driver.decide(dispute, 'lost');
    await shop.deliver();
    expect((await seen()).slice(0, 2)).toEqual(before.slice(0, 2));
    expect((await shop.atProvider()).status).toBe('active');
  });

  it('about a yearly plan holds back the credits of each month that starts meanwhile', async () => {
    await shop.bought(PRO_YEAR);
    const dispute = await shop.driver.dispute(paymentOf(await invoiceOf('plan')));
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro']);
    shop.h.clock.set('2027-01-12T12:00:00Z');
    await shop.sweep();
    expect(await seen()).toEqual(['active', 'pro']);
    await shop.driver.decide(dispute, 'won');
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
  });
});

describe('a plan an operator ends', () => {
  it('goes at once with its credits, and the time left is paid back', async () => {
    await shop.bought(PRO);
    await shop.bought(PACK);
    shop.h.clock.advance(10 * DAY_MS);
    const answer = await endPlan({ refund: true });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ org_id: ORG, state: 'free' });
    // 21 of the period's 31 days are left. The pack stays.
    const back = Math.floor((8_700 * 21) / 31);
    expect(await refunds()).toMatchObject([
      {
        kind: 'unused_time',
        amount_minor: String(back),
        status: 'paid',
        reason: 'As agreed',
        requested_by: 'operator',
      },
    ]);
    expect(await seen()).toEqual(['free', 'free', 'plan 300', 'pack 1000']);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'operator' });
    expect((await shop.atProvider()).status).toBe('ended');
    expect(shop.events(ORG).at(-1)).toEqual([
      'billing.plan_changed',
      { plan: 'free', previous_plan: 'pro', interval: null, state: 'free' },
    ]);
    await shop.deliver();
    await shop.sweep();
    expect(await seen()).toEqual(['free', 'free', 'plan 300', 'pack 1000']);
    expect(detail(await endPlan({ refund: true }))).toEqual([409, 'This organization has no paid plan to end.']);
    // It may buy again.
    await shop.bought(STARTER);
    expect((await seen()).slice(0, 2)).toEqual(['active', 'starter']);
  });

  it('pays an upgrade back from the day it was paid, and nothing without `refund`', async () => {
    await shop.bought(STARTER);
    shop.h.clock.advance(20 * DAY_MS);
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: PRO });
    shop.h.clock.advance(5 * DAY_MS);
    await endPlan({ refund: true });
    const amounts = (await refunds()).map((one) => Number(one.amount_minor)).sort((a, b) => a - b);
    expect(amounts).toEqual([Math.floor((3_700 * 6) / 31), Math.floor((5_000 * 6) / 11)]);

    await shop.bought(STARTER);
    const before = (await refunds()).length;
    await endPlan({ refund: false });
    expect((await refunds()).length).toBe(before);
    expect((await seen()).slice(0, 2)).toEqual(['free', 'free']);
  });

  it('stays when the provider does not answer', async () => {
    await shop.bought(PRO);
    await shop.driver.failNext('unavailable');
    expect((await endPlan({ refund: true })).status).toBe(503);
    expect((await seen()).slice(0, 2)).toEqual(['active', 'pro']);
    expect(await refunds()).toEqual([]);
    expect(
      (
        await shop.call('POST', '/v1/ops/billing/accounts/org_nobody/end-plan', 'operator', {
          refund: true,
          reason: 'x',
        })
      ).status,
    ).toBe(404);
  });
});

describe('an organization that is not there any more', () => {
  it('whose claim was lost gets the unused time back, and is never enrolled again', async () => {
    const enrolments = new EnrolmentService({ db: database.db as never, limits: shop.h.limits });
    const enrol = { productOrgId: OPERATOR, business: 'allopages:9', claimFinalAt: null, version: 1 };
    await enrolments.enrol(ORG, enrol);
    await shop.bought(PRO);
    await enrolments.end(ORG, OPERATOR);
    await enrolments.end(ORG, OPERATOR);
    await shop.sweep();
    await shop.deliver();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'claim_lost' });
    expect(await refunds()).toMatchObject([
      { kind: 'unused_time', amount_minor: '8700', status: 'paid', requested_by: null },
    ]);
    await expect(enrolments.enrol(ORG, { ...enrol, version: 2 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(enrolments.end(OTHER, OPERATOR)).rejects.toMatchObject({ code: 'not_found' });
    await expect(enrolments.end(ORG, OTHER)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('gets the unused time back too when it was closed in the kit meanwhile', async () => {
    const enrolments = new EnrolmentService({ db: database.db as never, limits: shop.h.limits });
    await enrolments.enrol(ORG, { productOrgId: OPERATOR, business: 'allopages:9', claimFinalAt: null, version: 1 });
    await shop.bought(PRO);
    await enrolments.end(ORG, OPERATOR);
    await kitStatus('deleted');
    await shop.sweep();
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'claim_lost' });
    expect(await refunds()).toMatchObject([{ kind: 'unused_time', status: 'paid' }]);
  });

  it('that was deleted ends without a refund', async () => {
    await shop.bought(PRO);
    await kitStatus('deleted');
    await shop.sweep();
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'deleted' });
    expect((await shop.atProvider()).status).toBe('ended');
    expect(await refunds()).toEqual([]);
  });

  it('that is suspended is not charged until it is back', async () => {
    await shop.bought(STARTER);
    await kitStatus('suspended');
    await shop.sweep();
    expect(await shop.atProvider()).toMatchObject({ paused: true, status: 'active' });
    await shop.renews();
    expect((await invoices()).filter((one) => one.status !== 'void').map((one) => one.kind)).toEqual(['plan']);
    await shop.sweep();
    expect(await shop.subscription()).toMatchObject({ status: 'active', late_since: null });

    await kitStatus('active');
    await shop.sweep();
    expect(await shop.atProvider()).toMatchObject({ paused: false });
    const { period } = await shop.atProvider();
    shop.h.clock.set(new Date(period.end.getTime() + 1_000));
    await shop.driver.renew((await shop.subscription()).provider_subscription_id ?? '');
    await shop.sweep();
    await shop.deliver();
    expect((await invoices()).filter((one) => one.status === 'paid').map((one) => one.kind)).toEqual([
      'renewal',
      'plan',
    ]);
    expect((await seen()).slice(0, 2)).toEqual(['active', 'starter']);
  });

  it('that is suspended after canceling still ends', async () => {
    await shop.bought(STARTER);
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    await kitStatus('suspended');
    await shop.sweep();
    expect(await shop.atProvider()).toMatchObject({ paused: false, cancels: true });
    shop.h.clock.advance(32 * DAY_MS);
    await shop.sweep();
    await shop.deliver();
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'canceled' });
  });
});

describe('an order that waits for an operator', () => {
  const orders = async (query: string): Promise<Json[]> =>
    (await shop.call('GET', `/v1/ops/billing/orders${query}`, 'operator')).body.items as Json[];
  const resolve = (id: unknown, body: Json): Promise<Answer> =>
    shop.call('POST', `/v1/ops/billing/orders/${id}/resolve`, 'operator', {
      reason: 'It cost another amount',
      ...body,
    });

  /** A payment whose amount isn't the order's, as a bug of ours might make one. */
  async function odd(item: string): Promise<Json> {
    const answer = await shop.call('POST', '/v1/billing/checkout', 'owner', { item });
    const { id } = answer.body.order as Json;
    await shop.read(ORG, (db) =>
      db.updateTable('billing.orders').set({ amount_minor: 1 }).where('id', '=', String(id)).execute(),
    );
    await shop.driver.pay(await shop.checkoutId(id));
    await shop.deliver();
    const [found] = await orders(`?status=review&org_id=${ORG}`);
    if (found === undefined) throw new Error('no order in review');
    return found;
  }

  it('is paid back in full, and the subscription it started ends', async () => {
    const order = await odd(PRO);
    expect(order).toMatchObject({
      org_id: ORG,
      org_name: `Test ${ORG}`,
      kind: 'plan',
      item: PRO,
      status: 'review',
      reason: 'another_amount',
      requested_by: 'owner',
      resolution: null,
    });
    const checkout = await shop.provider.read({ kind: 'checkout', id: await shop.checkoutId(order.id) });
    const stray = checkout?.kind === 'checkout' ? (checkout.subscriptionId ?? '') : '';
    const answer = await resolve(order.id, { decision: 'refund' });
    expect(answer.body).toMatchObject({
      status: 'canceled',
      resolution: 'refunded',
      resolved_by: 'operator',
      resolved_note: 'It cost another amount',
    });
    expect(await refunds()).toMatchObject([
      { kind: 'order', amount_minor: '8700', total_minor: '9831', status: 'paid' },
    ]);
    expect(await shop.provider.read({ kind: 'subscription', id: stray })).toMatchObject({ status: 'ended' });
    await shop.deliver({ times: 2 });
    await shop.sweep();
    expect(await orders('?status=review')).toEqual([]);
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(detail(await resolve(order.id, { decision: 'refund' }))).toEqual([
      409,
      "This order doesn't wait for an operator: it is canceled.",
    ]);
    // Nothing is in the way of buying it now.
    await shop.bought(PRO);
    expect((await seen()).slice(0, 2)).toEqual(['active', 'pro']);
  });

  it('is closed when the operator settles it another way', async () => {
    await shop.bought(STARTER);
    const order = await odd(PACK);
    expect((await resolve(order.id, { decision: 'close' })).body).toMatchObject({
      status: 'canceled',
      resolution: 'closed',
    });
    expect(await refunds()).toEqual([]);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await resolve('order_missing', { decision: 'close' })).status).toBe(404);
  });

  it('is listed with every other, newest first, a page at a time', async () => {
    await shop.bought(STARTER);
    shop.h.clock.advance(60_000);
    await shop.bought(PRO, 'other');
    shop.h.clock.advance(60_000);
    await shop.bought(PACK);
    const first = await shop.call('GET', '/v1/ops/billing/orders?limit=2', 'operator');
    expect((first.body.items as Json[]).map((one) => [one.org_id, one.item])).toEqual([
      [ORG, PACK],
      [OTHER, PRO],
    ]);
    const cursor = encodeURIComponent(String(first.body.next_cursor));
    const rest = await shop.call('GET', `/v1/ops/billing/orders?limit=2&cursor=${cursor}`, 'operator');
    expect((rest.body.items as Json[]).map((one) => one.item)).toEqual([STARTER]);
    expect(rest.body.next_cursor).toBeNull();
    expect((await orders(`?org_id=${OTHER}`)).map((one) => one.item)).toEqual([PRO]);
    const pages = await shop.call('GET', '/v1/ops/billing/invoices?limit=2', 'operator');
    expect((pages.body.items as Json[]).map((one) => one.kind)).toEqual(['pack', 'plan']);
    const next = encodeURIComponent(String(pages.body.next_cursor));
    const last = await shop.call('GET', `/v1/ops/billing/invoices?limit=2&cursor=${next}`, 'operator');
    expect((last.body.items as Json[]).map((one) => one.org_id)).toEqual([ORG]);
    expect((await shop.call('GET', '/v1/ops/billing/orders?cursor=nonsense', 'operator')).status).toBe(422);
  });
});

describe('the catalog at the provider', () => {
  const run = async (kind: string): Promise<Json> => {
    shop.h.clock.advance(1_000);
    const answer = await shop.call('POST', `/v1/ops/billing/catalog/${kind}`, 'operator');
    expect(answer.status).toBe(202);
    return answer.body;
  };
  const changes = (body: Json): Array<Json> => {
    const providers = (body.result as { providers: Record<string, { changes?: Json[] }> }).providers;
    return providers[shop.provider.id]?.changes ?? [];
  };

  it('is brought to what is on sale, and checked against it', async () => {
    const planned = await run('plan');
    expect(planned).toMatchObject({ kind: 'plan', status: 'done' });
    expect(changes(planned).every((one) => one.action === 'create')).toBe(true);
    const ids = changes(planned).map((one) => one.itemId);
    for (const id of [STARTER, PRO, PRO_YEAR, PACK, 'extra-number-month-cad@1', 'extra-number-month-cad@1:year']) {
      expect(ids).toContain(id);
    }
    expect(await run('verify')).toMatchObject({ status: 'failed' });
    expect(await run('apply')).toMatchObject({ status: 'done' });
    const verified = await run('verify');
    expect(verified).toMatchObject({ status: 'done' });
    expect(changes(verified)).toEqual([]);
    const read = await shop.call('GET', '/v1/ops/billing/catalog', 'operator');
    expect(read.body.last_run).toEqual(verified);
  });

  it('says when a provider does not answer', async () => {
    await shop.driver.failNext('unavailable');
    const body = await run('apply');
    expect(body).toMatchObject({ status: 'failed' });
    expect(body.result).toMatchObject({ providers: { [shop.provider.id]: { mode: 'test', error: 'unavailable' } } });
  });

  it('is sold by the provider an operator reads here', async () => {
    const path = '/v1/ops/billing/provider';
    expect((await shop.call('GET', path, 'operator')).body).toEqual({
      active: 'stripe',
      providers: [
        { id: 'stripe', level: 'live', healthy: true, mode: 'test', plans: 0, leaving: null },
        { id: 'authorizenet', level: 'ready', healthy: false, mode: null, plans: 0, leaving: null },
      ],
    });
    await shop.driver.failNext('auth');
    const { providers } = (await shop.call('GET', path, 'operator')).body;
    expect((providers as Json[])[0]).toMatchObject({ healthy: false });
  });
});
