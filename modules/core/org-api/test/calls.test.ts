// `/v1/usage` and `/v1/audit` (10.4; 12; briefs QUESTIONS.md Q10): usage per month in the
// organization's time zone (read from billing.usage), the audit log with the operator's access, and one
// organization kept from another. The calls endpoints moved to modules/calls/history.

import type { KitCaller } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { monthAt } from '../src/index.ts';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_calls_a';
const OTHER = 'org_calls_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  reader: caller(['voice.calls.read'], ORG, NOW),
  manager: caller(['voice.calls.manage'], ORG, NOW),
  deleter: caller(['voice.calls.read', 'voice.agents.manage'], ORG, NOW),
  billing: caller(['voice.billing.read'], ORG, NOW),
  owner: caller(['voice.credentials.manage'], ORG, NOW),
  other: caller(['voice.calls.read', 'voice.agents.manage', 'voice.calls.manage', 'voice.billing.read'], OTHER, NOW),
};

let api: TestApi;

beforeEach(async () => {
  await asPlatform(database, 'billing', (db) =>
    db.deleteFrom('billing.usage').where('org_id', 'like', 'org_calls_%').execute(),
  );
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.audit_log').where('org_id', 'like', 'org_calls_%').execute();
    await db.deleteFrom('core.orgs').where('id', 'like', 'org_calls_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  api = testApi(database, clock, CALLERS, {});
});

describe('/v1/usage', () => {
  let used = 0;
  async function use(
    at: string,
    kind: 'voice_in_seconds' | 'sms_segments' | 'sms_in_segments' | 'mms',
    quantity: number,
    orgId = ORG,
    paidBy: 'org' | 'deployment' = 'deployment',
  ) {
    used += 1;
    await asOrg(database, orgId, 'billing', (db) =>
      db
        .insertInto('billing.usage')
        .values({
          org_id: orgId,
          kind,
          quantity: String(quantity),
          source_module: kind === 'voice_in_seconds' ? 'calls' : 'sms',
          source_id: `src_${used}`,
          vendor: kind === 'voice_in_seconds' ? 'openai' : 'twilio',
          paid_by: paidBy,
          at: new Date(at),
        })
        .execute(),
    );
  }

  it('sums one month in the organization’s time zone, this month by default', async () => {
    // Toronto is UTC-5 in December: 2026-12-01T03:00Z is still November there.
    await use('2026-12-01T03:00:00Z', 'voice_in_seconds', 30);
    await use('2026-12-01T06:00:00Z', 'voice_in_seconds', 60);
    await use('2026-12-05T06:00:00Z', 'voice_in_seconds', 40);
    await use('2026-12-05T06:00:00Z', 'voice_in_seconds', 15, ORG, 'org');
    await use('2026-12-05T06:00:00Z', 'sms_segments', 2);
    await use('2026-12-05T06:00:00Z', 'sms_segments', 99, OTHER);
    await use('2026-12-05T06:00:00Z', 'sms_in_segments', 3);
    // A kind the API has no name for (README.md "Other modules' tables") is left out.
    await use('2026-12-05T06:00:00Z', 'mms', 5);
    expect(monthAt(NOW, 'America/Toronto')).toBe('2026-12');
    expect((await api.call('GET', '/v1/usage', 'reader')).status).toBe(403);
    const res = await api.call('GET', '/v1/usage', 'billing');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      period: '2026-12',
      lines: [
        { kind: 'sms', vendor: 'twilio', paid_by: 'deployment', quantity: 2 },
        { kind: 'sms_in', vendor: 'twilio', paid_by: 'deployment', quantity: 3 },
        { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'deployment', quantity: 100 },
        { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'org', quantity: 15 },
      ],
    });
    const november = await api.call('GET', '/v1/usage?period=2026-11', 'billing');
    expect(november.body.lines).toEqual([
      { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'deployment', quantity: 30 },
    ]);
    expect((await api.call('GET', '/v1/usage?period=2026-13', 'billing')).status).toBe(422);
  });
});

describe('/v1/audit', () => {
  it('lists the organization’s entries newest first, with the operator’s, and filters them', async () => {
    await asPlatform(database, 'core', (db) =>
      db
        .insertInto('core.audit_log')
        .values([
          {
            org_id: ORG,
            actor: 'usr_a',
            actor_source: 'session:ses_1',
            module: 'core',
            act_as: false,
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: ORG,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            module: 'core',
            act_as: true,
            method: 'POST',
            route: '/v1/agents',
            target_id: null,
            status: 201,
          },
          {
            org_id: ORG,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            module: 'core',
            act_as: false,
            method: 'POST',
            route: '/v1/ops/orgs/{id}/suspend',
            target_id: ORG,
            status: 200,
          },
          {
            org_id: OTHER,
            actor: 'usr_b',
            actor_source: 'session:ses_3',
            module: 'core',
            act_as: false,
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: null,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            module: 'core',
            act_as: false,
            method: 'GET',
            route: '/v1/ops/orgs',
            target_id: null,
            status: 200,
          },
        ])
        .execute(),
    );
    expect((await api.call('GET', '/v1/audit', 'reader')).status).toBe(403);
    const all = await api.call('GET', '/v1/audit?limit=2', 'owner');
    expect(all.status).toBe(200);
    expect(all.body.items.map((e: { path: string }) => e.path)).toEqual(['/v1/ops/orgs/{id}/suspend', '/v1/agents']);
    expect(all.body.items[0]).toMatchObject({
      user_id: 'usr_staff',
      operator: true,
      method: 'POST',
      target_id: ORG,
      action: 'POST /v1/ops/orgs/{id}/suspend',
    });
    const rest = await api.call('GET', `/v1/audit?limit=2&cursor=${all.body.next_cursor}`, 'owner');
    expect(rest.body.items.map((e: { path: string }) => e.path)).toEqual(['/v1/org']);
    expect(rest.body.next_cursor).toBeNull();
    const operator = await api.call('GET', '/v1/audit?operator=true', 'owner');
    expect(operator.body.items).toHaveLength(2);
    const own = await api.call('GET', '/v1/audit?operator=false', 'owner');
    expect(own.body.items.map((e: { user_id: string }) => e.user_id)).toEqual(['usr_a']);
  });
});
