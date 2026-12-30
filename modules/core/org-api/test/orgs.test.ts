// `/v1/org` and `/v1/ops/orgs` (10.4; 6.4; contracts Q119, Q120, Q242, Q252, Q253, Q255): settings
// that only narrow the defaults, act-as refused on outbound settings, enabling from the kit, managed
// terms through W1-LIM's service, suspension, and one organization kept from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { readOrg } from '../src/org-settings.ts';
import { caller, OPERATOR, type TestApi, testApi } from './api-harness.ts';
import { asPlatform, ManualClock } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_orgs_a';
const OTHER = 'org_orgs_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  admin: caller(['voice.agents.manage', 'voice.outbound.manage'], ORG, NOW),
  agents: caller(['voice.agents.manage'], ORG, NOW),
  other: caller(['voice.agents.manage', 'voice.outbound.manage'], OTHER, NOW),
  operator: caller(['voice.ops.read', 'voice.ops.manage'], OPERATOR, NOW),
  billing: caller(['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR, NOW),
};

let limits: FakeBillingLimits;
let api: TestApi;

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) =>
    db.deleteFrom('calls.org_settings').where('org_id', 'like', 'org_orgs_%').execute(),
  );
  await asPlatform(database, 'core', (db) => db.deleteFrom('core.orgs').where('id', 'like', 'org_orgs_%').execute());
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto', locale: 'en-CA' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  limits = new FakeBillingLimits({ now: clock.now });
  api = testApi(database, clock, CALLERS, { limits });
});

const MANAGED = {
  allowances: { voiceMinutes: 100, textSegments: 10, transfers: 5, phoneNumbers: 2 },
  callLimitSeconds: null,
  outboundAllowed: true,
};
const empty = { owners: [], billing_managers: [], call_readers: [] };

describe('/v1/org', () => {
  it('shows the defaults while nothing is set', async () => {
    const res = await api.call('GET', '/v1/org', 'agents');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: ORG,
      name: 'Acme',
      timezone: 'America/Toronto',
      locale: 'en-CA',
      outbound: {
        enabled: false,
        window: { weekday_start: '09:00', weekday_end: '20:30', weekend_start: '10:00', weekend_end: '18:00' },
        caps: { calls_at_once: 2, calls_per_day: 50, share_of_included_minutes: 0.5 },
        voicemail: { leave_message: true },
        route_order: [],
        auto_callback: true,
      },
      backup_number: null,
      safety_net_mode: 'voicemail',
      retention: { recordings_days: 90, transcripts_years: 1 },
    });
  });

  it('narrows the outbound settings, and stores retention years as days', async () => {
    const res = await api.call('PATCH', '/v1/org', 'admin', {
      outbound: {
        window: { weekday_start: '10:00', weekend_end: '16:00' },
        caps: { calls_at_once: 1, share_of_included_minutes: 0.25 },
        voicemail: { leave_message: false },
        auto_callback: false,
      },
      retention: { recordings_days: 30, transcripts_years: 2 },
      backup_number: '+15145550100',
      safety_net_mode: 'forward',
    });
    expect(res.status).toBe(200);
    expect(res.body.outbound).toMatchObject({
      window: { weekday_start: '10:00', weekday_end: '20:30', weekend_start: '10:00', weekend_end: '16:00' },
      caps: { calls_at_once: 1, calls_per_day: 50, share_of_included_minutes: 0.25 },
      voicemail: { leave_message: false },
      auto_callback: false,
    });
    expect(res.body.retention).toEqual({ recordings_days: 30, transcripts_years: 2 });
    expect(res.body.safety_net_mode).toBe('forward');
    const row = await withOrg(database.db, ORG, readOrg);
    expect(row.transcript_retention_days).toBe(730);
    expect(row.outbound_minutes_percent).toBe(25);
  });

  it('refuses a setting wider than the default, and changes nothing', async () => {
    const wider = [
      { outbound: { window: { weekday_start: '08:30' } } },
      { outbound: { window: { weekend_end: '18:30' } } },
      { outbound: { window: { weekday_start: '20:00', weekday_end: '19:00' } } },
      { outbound: { caps: { calls_at_once: 3 } } },
      { outbound: { caps: { calls_per_day: 51 } } },
      { outbound: { caps: { share_of_included_minutes: 0.6 } } },
      { safety_net_mode: 'forward' },
    ];
    for (const body of wider) {
      const res = await api.call('PATCH', '/v1/org', 'admin', body);
      expect(res.status).toBe(422);
    }
    const row = await withOrg(database.db, ORG, readOrg);
    expect([row.outbound_window, row.outbound_calls_at_once, row.safety_net_mode]).toEqual([null, null, 'voicemail']);
  });

  it('keeps forward from losing its backup number', async () => {
    await api.call('PATCH', '/v1/org', 'admin', { backup_number: '+15145550100', safety_net_mode: 'forward' });
    expect((await api.call('PATCH', '/v1/org', 'admin', { backup_number: null })).status).toBe(422);
    const res = await api.call('PATCH', '/v1/org', 'admin', { backup_number: null, safety_net_mode: 'message' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ backup_number: null, safety_net_mode: 'message' });
  });

  it('needs both keys to change settings', async () => {
    expect((await api.call('PATCH', '/v1/org', 'agents', { locale: 'fr-CA' })).status).toBe(403);
  });

  it('refuses staff acting as the organization a change to an outbound setting, and lets them change the rest (Q242)', async () => {
    const actAs = { 'dr-act-as': ORG };
    const outbound = await api.call(
      'PATCH',
      '/v1/org',
      'operator',
      { outbound: { caps: { calls_per_day: 10 } } },
      actAs,
    );
    expect(outbound.status).toBe(403);
    const callback = await api.call('PATCH', '/v1/org', 'operator', { outbound: { auto_callback: false } }, actAs);
    expect(callback.status).toBe(403);
    // Sending the values in force changes nothing, so it is allowed.
    const same = await api.call(
      'PATCH',
      '/v1/org',
      'operator',
      { locale: 'fr-CA', outbound: { caps: { calls_per_day: 50 }, auto_callback: true } },
      actAs,
    );
    expect(same.status).toBe(200);
    expect(same.body.locale).toBe('fr-CA');
    expect((await withOrg(database.db, ORG, readOrg)).outbound_calls_per_day).toBe(50);
  });

  it('shows outbound enabled once accepted and while the account allows it', async () => {
    // The outbound acceptance lives in the calls module's settings (calls.org_settings).
    await asPlatform(database, 'calls', (db) =>
      db
        .insertInto('calls.org_settings')
        .values({ org_id: ORG, outbound_enabled_at: NOW })
        .onConflict((oc) => oc.column('org_id').doUpdateSet({ outbound_enabled_at: NOW }))
        .execute(),
    );
    limits.seedAccount(ORG, {
      state: 'managed',
      managed: MANAGED,
    });
    expect((await api.call('GET', '/v1/org', 'agents')).body.outbound.enabled).toBe(true);
    await withOrg(database.db, ORG, (tx) => limits.changeManagedTerms(tx, { outboundAllowed: false }));
    expect((await api.call('GET', '/v1/org', 'agents')).body.outbound.enabled).toBe(false);
  });

  it("keeps one organization from another's settings (12)", async () => {
    await api.call('PATCH', '/v1/org', 'other', { locale: 'fr-CA', outbound: { caps: { calls_at_once: 0 } } });
    const mine = await api.call('GET', '/v1/org', 'agents');
    expect(mine.body).toMatchObject({ id: ORG, locale: 'en-CA' });
    expect(mine.body.outbound.caps.calls_at_once).toBe(2);
  });
});

describe('/v1/ops/orgs', () => {
  it('enables a kit organization only when the kit answers active', async () => {
    api.kit.organizations.set('org_orgs_new', { name: 'New Co', status: 'active', ...empty });
    api.kit.organizations.set('org_orgs_susp', { name: 'Paused Co', status: 'suspended', ...empty });
    const made = await api.call('PUT', '/v1/ops/orgs/org_orgs_new', 'operator', {
      timezone: 'America/Vancouver',
      locale: 'en',
    });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      id: 'org_orgs_new',
      name: 'New Co',
      kit_status: 'active',
      suspended_at: null,
      allowances: null,
    });
    const again = await api.call('PUT', '/v1/ops/orgs/org_orgs_new', 'operator', {
      timezone: 'America/Toronto',
      locale: 'fr-CA',
    });
    expect(again.status).toBe(200);
    expect(
      (await api.call('PUT', '/v1/ops/orgs/org_orgs_susp', 'operator', { timezone: 'America/Toronto', locale: 'en' }))
        .status,
    ).toBe(409);
    expect(
      (await api.call('PUT', '/v1/ops/orgs/org_orgs_none', 'operator', { timezone: 'America/Toronto', locale: 'en' }))
        .status,
    ).toBe(404);
    api.kit.down = true;
    api.kit.organizations.set('org_orgs_later', { name: 'Later', status: 'active', ...empty });
    expect(
      (await api.call('PUT', '/v1/ops/orgs/org_orgs_later', 'operator', { timezone: 'America/Toronto', locale: 'en' }))
        .status,
    ).toBe(503);
    const rows = await asPlatform(database, 'core', (db) =>
      db
        .selectFrom('core.orgs')
        .select('id')
        .where('id', 'in', ['org_orgs_susp', 'org_orgs_none', 'org_orgs_later'])
        .execute(),
    );
    expect(rows).toEqual([]);
  });

  it('reads and changes a managed account through the limits service, with voice.billing.manage for allowances (Q50, Q253)', async () => {
    limits.seedAccount(ORG, {
      state: 'managed',
      managed: MANAGED,
    });
    const got = await api.call('GET', `/v1/ops/orgs/${ORG}`, 'operator');
    expect(got.body).toMatchObject({
      outbound_allowed: true,
      allowances: { voice_minutes: 100, text_segments: 10, transfers: 5, phone_numbers: 2 },
    });
    const allowances = { voice_minutes: 200, text_segments: 20, transfers: 6, phone_numbers: 3 };
    expect((await api.call('PATCH', `/v1/ops/orgs/${ORG}`, 'operator', { allowances })).status).toBe(403);
    const changed = await api.call('PATCH', `/v1/ops/orgs/${ORG}`, 'billing', { allowances, outbound_allowed: false });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ outbound_allowed: false, allowances });
    const credits = { allowances: { ...allowances, ai_credits: 9_000 } };
    expect((await api.call('PATCH', `/v1/ops/orgs/${ORG}`, 'billing', credits)).body).toMatchObject(credits);
    const stale = await api.call(
      'PATCH',
      `/v1/ops/orgs/${ORG}`,
      'operator',
      { outbound_allowed: true },
      { 'if-match': got.etag as string },
    );
    expect(stale.status).toBe(412);
  });

  it('If-Match compares against the organization as it is once a change in progress commits (review item 32)', async () => {
    limits.seedAccount(ORG, {
      state: 'managed',
      managed: MANAGED,
    });
    const got = await api.call('GET', `/v1/ops/orgs/${ORG}`, 'operator');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Another change holds the organization's row: renamed, not yet committed. Ours starts only once
    // it holds the row, so ours is the one that waits.
    let held: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const other = database.owner.transaction().execute(async (trx) => {
      await sql`update core.orgs set name = 'Renamed' where id = ${ORG}`.execute(trx);
      held();
      await gate;
    });
    await holding;
    const waiting = async () =>
      database.owner.transaction().execute(async (trx) => {
        const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_locks where not granted`.execute(
          trx,
        );
        return rows[0]?.n ?? 0;
      });
    const ours = api.call(
      'PATCH',
      `/v1/ops/orgs/${ORG}`,
      'operator',
      { outbound_allowed: false },
      { 'if-match': got.etag as string },
    );
    for (let i = 0; i < 200 && (await waiting()) === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await waiting()).toBeGreaterThan(0);
    release();
    await other;
    expect((await ours).status).toBe(412);
    expect((await api.call('GET', `/v1/ops/orgs/${ORG}`, 'operator')).body).toMatchObject({
      name: 'Renamed',
      outbound_allowed: true,
    });
  });

  it("shows an account that isn't managed without allowances, and refuses changing its terms with 409", async () => {
    const got = await api.call('GET', `/v1/ops/orgs/${OTHER}`, 'operator');
    expect(got.body.allowances).toBeNull();
    expect(typeof got.body.outbound_allowed).toBe('boolean');
    expect((await api.call('PATCH', `/v1/ops/orgs/${OTHER}`, 'operator', { outbound_allowed: false })).status).toBe(
      409,
    );
    expect((await api.call('GET', '/v1/ops/orgs/org_orgs_missing', 'operator')).status).toBe(404);
  });

  it('suspends and resumes, keeping the first suspension time, and lists by suspension (Q255)', async () => {
    const suspended = await api.call('POST', `/v1/ops/orgs/${ORG}/suspend`, 'operator', { reason: 'Chargeback' });
    expect(suspended.status).toBe(200);
    expect(suspended.body.suspended_at).toBe(NOW.toISOString());
    clock.advance(1_000);
    expect(
      (await api.call('POST', `/v1/ops/orgs/${ORG}/suspend`, 'operator', { reason: 'Again' })).body.suspended_at,
    ).toBe(NOW.toISOString());
    await asPlatform(database, 'core', (db) =>
      db.updateTable('core.orgs').set({ kit_status: 'suspended' }).where('id', '=', OTHER).execute(),
    );
    const listed = await api.call('GET', '/v1/ops/orgs?suspended=true', 'operator');
    expect(
      listed.body.items.map((item: { id: string }) => item.id).filter((id: string) => id.startsWith('org_orgs_')),
    ).toEqual([ORG, OTHER]);
    const resumed = await api.call('POST', `/v1/ops/orgs/${ORG}/resume`, 'operator', { reason: 'Paid' });
    expect(resumed.body.suspended_at).toBeNull();
    const active = await api.call('GET', '/v1/ops/orgs?suspended=false', 'operator');
    expect(
      active.body.items.map((item: { id: string }) => item.id).filter((id: string) => id.startsWith('org_orgs_')),
    ).toEqual([ORG]);
  });

  it('pages the organizations by ID', async () => {
    const first = await api.call('GET', '/v1/ops/orgs?limit=1', 'operator');
    expect(first.body.items).toHaveLength(1);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await api.call('GET', `/v1/ops/orgs?limit=1&cursor=${first.body.next_cursor}`, 'operator');
    expect(second.body.items[0].id > first.body.items[0].id).toBe(true);
  });

  it('is refused to organization tokens and to staff without an operator key', async () => {
    expect((await api.call('GET', '/v1/ops/orgs', 'admin')).status).toBe(403);
  });
});
