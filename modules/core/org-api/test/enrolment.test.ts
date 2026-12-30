// `/v1/orgs/{id}/enrolment` (docs/design/billing-design.md, sections 1 and 10; contracts Q285): a trusted
// product's server opens a verified business's account; nobody else may, and an organization new to Voice
// is read from the kit first.

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeBillingLimits, FakeEnrolments } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { useProductOrgs } from '../src/enrolment-routes.ts';
import { env } from '../src/env.ts';
import { caller, OPERATOR, type TestApi, testApi } from './api-harness.ts';
import { asPlatform, ManualClock } from './helpers.ts';

const database = useTestDatabase();
const PRODUCT = 'org_enrol_product';
const SHOP = 'org_enrol_shop';
const clock = new ManualClock();
const NOW = clock.now();
const PATH = `/v1/orgs/${SHOP}/enrolment`;

const CALLERS: Record<string, KitCaller> = {
  product: caller(['voice.enrolments.manage'], PRODUCT, NOW),
  productStaff: caller(['voice.agents.manage', 'voice.billing.manage'], PRODUCT, NOW),
  // The permission in an organization nobody said to trust.
  stranger: caller(['voice.enrolments.manage'], 'org_enrol_stranger', NOW),
  shop: caller(['voice.enrolments.manage', 'voice.billing.manage'], SHOP, NOW),
  operator: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR, NOW),
};

const BODY = {
  version: 1,
  business: 'biz_1',
  claim_final_at: null as string | null,
  timezone: 'America/Montreal',
  locale: 'fr-CA',
};
const empty = { owners: [], billing_managers: [], call_readers: [] };

let enrolments: FakeEnrolments;
let api: TestApi;

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) =>
    db.deleteFrom('calls.org_settings').where('org_id', 'like', 'org_enrol_%').execute(),
  );
  await asPlatform(database, 'core', (db) => db.deleteFrom('core.orgs').where('id', 'like', 'org_enrol_%').execute());
  await database.seedOrg(PRODUCT, { name: 'Directory' });
  enrolments = new FakeEnrolments({ now: clock.now });
  api = testApi(database, clock, CALLERS, { enrolments, limits: new FakeBillingLimits({ now: clock.now }) });
  api.kit.organizations.set(SHOP, { name: 'Corner Shop', status: 'active', ...empty });
  useProductOrgs(api.services, [PRODUCT]);
});

const shopRow = () =>
  asPlatform(database, 'core', (db) =>
    db
      .selectFrom('core.orgs')
      .select(['name', 'timezone', 'locale', 'kit_status'])
      .where('id', '=', SHOP)
      .executeTakeFirst(),
  );

describe('PUT /v1/orgs/{id}/enrolment', () => {
  it("turns Voice on for the business's organization, with the kit's name, and answers its account", async () => {
    const res = await api.call('PUT', PATH, 'product', { ...BODY, claim_final_at: '2026-12-16T09:00:00Z' });
    expect([res.status, res.body]).toEqual([
      200,
      {
        org_id: SHOP,
        business: 'biz_1',
        version: 1,
        claim_final_at: '2026-12-16T09:00:00.000Z',
        state: 'free',
        plan: { key: 'free', name: 'Free', version: 1 },
        limits: { agents: 1, knowledge_mb: 10, phone_numbers: 0, directory_posts: 20 },
        trial: { status: 'waiting', available_from: '2026-12-16T09:00:00.000Z', ends_at: null },
      },
    ]);
    expect(await shopRow()).toEqual({
      name: 'Corner Shop',
      timezone: 'America/Montreal',
      locale: 'fr-CA',
      kit_status: 'active',
    });
    expect(enrolments.asked[0]?.input.productOrgId).toBe(PRODUCT);
    const read = await api.call('GET', PATH, 'product');
    expect([read.status, read.body]).toEqual([200, res.body]);
  });

  it("leaves an organization's own settings alone the second time, and doesn't need the kit then", async () => {
    await api.call('PUT', PATH, 'product', BODY);
    api.kit.down = true;
    const again = await api.call('PUT', PATH, 'product', { ...BODY, version: 2, timezone: 'Asia/Tokyo', locale: 'ja' });
    expect([again.status, again.body.version]).toEqual([200, 2]);
    expect(await shopRow()).toMatchObject({ timezone: 'America/Montreal', locale: 'fr-CA' });
  });

  it('opens nothing for an organization the kit does not have, has suspended, or cannot answer for', async () => {
    const answers: number[] = [];
    api.kit.organizations.delete(SHOP);
    answers.push((await api.call('PUT', PATH, 'product', BODY)).status);
    api.kit.organizations.set(SHOP, { status: 'suspended', ...empty });
    answers.push((await api.call('PUT', PATH, 'product', BODY)).status);
    api.kit.organizations.set(SHOP, { fail: 500 });
    answers.push((await api.call('PUT', PATH, 'product', BODY)).status);
    expect(answers).toEqual([404, 409, 503]);
    expect(await shopRow()).toBeUndefined();
    expect(enrolments.asked).toEqual([]);
  });

  it('is for a trusted product with the permission, and nobody else', async () => {
    for (const token of ['productStaff', 'stranger', 'shop', 'operator']) {
      expect([token, (await api.call('PUT', PATH, token, BODY)).status]).toEqual([token, 403]);
      expect([token, (await api.call('GET', PATH, token)).status]).toEqual([token, 403]);
    }
    // Nor does an operator do it in the product's name.
    expect((await api.call('PUT', PATH, 'operator', BODY, { 'dr-act-as': PRODUCT })).status).toBe(403);
    // With no product to trust, the permission opens nothing.
    useProductOrgs(api.services, []);
    expect((await api.call('PUT', PATH, 'product', BODY)).status).toBe(403);
    expect(await shopRow()).toBeUndefined();
  });

  it("refuses the product's own organization, and a body without its parts", async () => {
    expect((await api.call('PUT', `/v1/orgs/${PRODUCT}/enrolment`, 'product', BODY)).status).toBe(422);
    for (const wrong of [{ version: 0 }, { business: '' }, { timezone: 'Mars/Olympus' }, { claim_final_at: 'soon' }]) {
      expect((await api.call('PUT', PATH, 'product', { ...BODY, ...wrong })).status).toBe(422);
    }
  });

  it("passes on billing's refusal: the organization stands for another business", async () => {
    await api.call('PUT', PATH, 'product', BODY);
    expect((await api.call('PUT', PATH, 'product', { ...BODY, version: 2, business: 'biz_2' })).status).toBe(409);
  });
});

describe('GET /v1/orgs/{id}/enrolment', () => {
  it('answers 404 for an organization Voice has not, and for one the product did not enrol', async () => {
    expect((await api.call('GET', PATH, 'product')).status).toBe(404);
    await database.seedOrg(SHOP, { name: 'Corner Shop' });
    expect((await api.call('GET', PATH, 'product')).status).toBe(404);
  });
});

describe('DELETE /v1/orgs/{id}/enrolment', () => {
  it('says that the business is gone, once, and for good', async () => {
    expect((await api.call('DELETE', PATH, 'product')).status).toBe(404);
    await api.call('PUT', PATH, 'product', BODY);
    expect((await api.call('DELETE', PATH, 'product')).status).toBe(204);
    expect((await api.call('DELETE', PATH, 'product')).status).toBe(204);
    expect([...enrolments.ended]).toEqual([SHOP]);
    expect((await api.call('PUT', PATH, 'product', { ...BODY, version: 2 })).status).toBe(409);
  });

  it('is only for the product that enrolled it', async () => {
    await api.call('PUT', PATH, 'product', BODY);
    for (const token of ['productStaff', 'stranger', 'shop', 'operator']) {
      expect([token, (await api.call('DELETE', PATH, token)).status]).toEqual([token, 403]);
    }
    useProductOrgs(api.services, [PRODUCT, 'org_enrol_stranger']);
    expect((await api.call('DELETE', PATH, 'stranger')).status).toBe(404);
    expect(enrolments.ended.size).toBe(0);
  });
});

describe('VOICE_PRODUCT_ORG_IDS', () => {
  it('is a list separated by commas, empty when unset', () => {
    expect(env.read({ VOICE_PRODUCT_ORG_IDS: ' org_a, org_b,,' }).VOICE_PRODUCT_ORG_IDS).toEqual(['org_a', 'org_b']);
    expect(env.read({}).VOICE_PRODUCT_ORG_IDS).toEqual([]);
  });
});
