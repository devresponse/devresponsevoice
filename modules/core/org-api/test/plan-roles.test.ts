// The role an organization's tier is in AUTH (contracts Q284), against a fake of the kit's
// `PUT /api/v1/organizations/{id}/plan` over HTTP.

import { type PlanRole, PlanRoleError } from '@devresponse/voice-contracts';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { createPlanRoles, planRolesFromEnv } from '../src/plan-roles.ts';
import { CLIENT_ID, CLIENT_SECRET, FakeKit, KIT_URL, ManualClock } from './helpers.ts';

const ORG = 'org_plan';
const ROLE: PlanRole = {
  version: 5,
  plan: { key: 'pro', version: 1, name: 'Pro', features: ['texts', 'campaigns'] },
  endsAt: new Date('2027-01-08T00:00:00Z'),
};

let kit: FakeKit;
const plans = (options: { clientSecret?: string } = {}) =>
  createPlanRoles({
    kitUrl: `${KIT_URL}/`,
    clientId: CLIENT_ID,
    clientSecret: options.clientSecret ?? CLIENT_SECRET,
    fetch: kit.fetch,
    now: new ManualClock().now,
    timeoutMs: 50,
  });

/** The error `set` throws. */
async function refusal(work: Promise<unknown>): Promise<PlanRoleError> {
  const error = await work.then(
    () => null,
    (thrown) => thrown,
  );
  expect(error).toBeInstanceOf(PlanRoleError);
  return error as PlanRoleError;
}

beforeEach(() => {
  kit = new FakeKit();
  kit.plans.set(ORG, null);
});

describe('createPlanRoles', () => {
  it('sends the tier as its own client, and answers what the kit holds', async () => {
    const service = plans();
    expect(service.configured).toBe(true);
    expect(await service.set(ORG, ROLE)).toEqual({ known: true, version: 5, unknownFeatures: [] });
    expect(kit.plans.get(ORG)).toEqual({
      version: 5,
      plan: { key: 'pro', version: 1, name: 'Pro', features: ['texts', 'campaigns'] },
      endsAt: '2027-01-08T00:00:00.000Z',
    });
    // An older one changes nothing, and the answer says so.
    expect(await service.set(ORG, { ...ROLE, version: 4, endsAt: null })).toEqual({
      known: true,
      version: 5,
      unknownFeatures: [],
    });
    expect(kit.tokenRequests).toBe(1);
  });

  it('says when the kit has no such organization', async () => {
    expect(await plans().set('org_nobody', ROLE)).toEqual({ known: false });
  });

  it('exchanges its secret again when the kit stopped taking the token', async () => {
    const service = plans();
    await service.set(ORG, ROLE);
    kit.revokeTokens();
    expect(await service.set(ORG, { ...ROLE, version: 6 })).toMatchObject({ known: true, version: 6 });
    expect(kit.tokenRequests).toBe(2);
  });

  it('throws what failed, without the secret', async () => {
    kit.plans.set(ORG, { fail: 403 });
    expect((await refusal(plans().set(ORG, ROLE))).reason).toBe('http_403');
    kit.plans.set(ORG, 'malformed');
    expect((await refusal(plans().set(ORG, ROLE))).reason).toBe('malformed');
    kit.down = true;
    expect((await refusal(plans().set(ORG, ROLE))).reason).toBe('http_503');
    kit.down = false;
    const wrong = await refusal(plans({ clientSecret: 'wrong' }).set(ORG, ROLE));
    expect(wrong.reason).toBe('http_401');
    expect(wrong.message).not.toContain('wrong');
  });

  it('is off until both of its settings are there', async () => {
    const none = {
      KIT_PLATFORM_CLIENT_ID: CLIENT_ID,
      KIT_PLATFORM_CLIENT_SECRET: CLIENT_SECRET,
      KIT_PLANS_CLIENT_ID: undefined,
      KIT_PLANS_CLIENT_SECRET: undefined,
    };
    expect(planRolesFromEnv(none, KIT_URL).configured).toBe(false);
    const half = planRolesFromEnv({ ...none, KIT_PLANS_CLIENT_ID: CLIENT_ID }, KIT_URL, { fetch: kit.fetch });
    expect(half.configured).toBe(false);
    expect((await refusal(half.set(ORG, ROLE))).reason).toBe('not_configured');
    expect(kit.requests).toBe(0);
    const both = { ...none, KIT_PLANS_CLIENT_ID: CLIENT_ID, KIT_PLANS_CLIENT_SECRET: CLIENT_SECRET };
    expect(planRolesFromEnv(both, KIT_URL).configured).toBe(true);
  });
});
