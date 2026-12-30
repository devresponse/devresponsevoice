// `/v1/billing/holds` (docs/design/billing-design.md, section 10; contracts Q287): a trusted product's
// server charges its own AI work to a business; nobody else may. What the credits do is billing's
// (modules/billing/service/test/product-holds.test.ts).

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeProductHolds } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { useProductOrgs } from '../src/enrolment-routes.ts';
import { caller, OPERATOR, type TestApi, testApi } from './api-harness.ts';
import { ManualClock } from './helpers.ts';

const database = useTestDatabase();
const PRODUCT = 'org_hold_product';
const SHOP = 'org_hold_shop';
const clock = new ManualClock();
const NOW = clock.now();
const PATH = '/v1/billing/holds';

const CALLERS: Record<string, KitCaller> = {
  product: caller(['voice.enrolments.manage'], PRODUCT, NOW),
  productStaff: caller(['voice.billing.manage'], PRODUCT, NOW),
  stranger: caller(['voice.enrolments.manage'], 'org_hold_stranger', NOW),
  shop: caller(['voice.enrolments.manage', 'voice.billing.manage'], SHOP, NOW),
  operator: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR, NOW),
};
const BODY = { org_id: SHOP, credits: 2.5, purpose: 'Page text in French' };

let holds: FakeProductHolds;
let api: TestApi;

beforeAll(async () => {
  await database.seedOrg(PRODUCT, { name: 'Directory' });
});

beforeEach(() => {
  holds = new FakeProductHolds({ now: clock.now });
  holds.left.set(SHOP, 10_000);
  api = testApi(database, clock, CALLERS, { productHolds: holds });
  useProductOrgs(api.services, [PRODUCT]);
});

describe('/v1/billing/holds', () => {
  it('holds credits, then charges what the work cost, in credits and not thousandths', async () => {
    const held = await api.call('POST', PATH, 'product', BODY);
    expect([held.status, held.body]).toEqual([
      201,
      {
        id: held.body.id,
        org_id: SHOP,
        status: 'held',
        credits: 2.5,
        charged: null,
        purpose: 'Page text in French',
        expires_at: new Date(NOW.getTime() + 900_000).toISOString(),
        created_at: NOW.toISOString(),
      },
    ]);
    const settled = await api.call('POST', `${PATH}/${held.body.id}/settle`, 'product', { credits: 1.125 });
    expect([settled.status, settled.body.status, settled.body.charged]).toEqual([200, 'settled', 1.125]);
    expect(holds.left.get(SHOP)).toBe(8_875);
  });

  it('gives them back', async () => {
    const { body } = await api.call('POST', PATH, 'product', { ...BODY, seconds: 60 });
    expect(holds.left.get(SHOP)).toBe(7_500);
    const released = await api.call('POST', `${PATH}/${body.id}/release`, 'product');
    expect([released.status, released.body.status]).toEqual([200, 'released']);
    expect(holds.left.get(SHOP)).toBe(10_000);
  });

  it('says why it does not', async () => {
    const answers: number[] = [];
    for (const body of [
      { ...BODY, credits: 11 },
      { ...BODY, org_id: 'org_nobody' },
      { ...BODY, credits: 0 },
      { ...BODY, credits: 1.0005 },
      { ...BODY, credits: 1_001 },
      { ...BODY, seconds: 5 },
      { ...BODY, purpose: '' },
    ]) {
      answers.push((await api.call('POST', PATH, 'product', body)).status);
    }
    expect(answers).toEqual([409, 404, 422, 422, 422, 422, 422]);
    expect(holds.left.get(SHOP)).toBe(10_000);
  });

  it('is for a trusted product with the permission, and nobody else', async () => {
    const { body } = await api.call('POST', PATH, 'product', BODY);
    for (const token of ['productStaff', 'stranger', 'shop', 'operator']) {
      expect([token, (await api.call('POST', PATH, token, BODY)).status]).toEqual([token, 403]);
      const settled = await api.call('POST', `${PATH}/${body.id}/settle`, token, { credits: 1 });
      expect([token, settled.status]).toEqual([token, 403]);
      expect([token, (await api.call('POST', `${PATH}/${body.id}/release`, token)).status]).toEqual([token, 403]);
    }
    expect((await api.call('POST', PATH, 'operator', BODY, { 'dr-act-as': PRODUCT })).status).toBe(403);
    useProductOrgs(api.services, []);
    expect((await api.call('POST', PATH, 'product', BODY)).status).toBe(403);
    expect(holds.left.get(SHOP)).toBe(7_500);
  });
});
