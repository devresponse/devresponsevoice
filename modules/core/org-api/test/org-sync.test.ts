// The kit organization sync (6.4): it never suspends on a timeout, an error, a 404, a malformed answer
// or a missing setting, suspends only on an explicit `suspended` or `deleted`, copies the name, and
// alerts the operator after 30 minutes without a good read.

import { KIT_SYNC } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { syncOrgsJob } from '../src/jobs.ts';
import { createKitPlatformClient } from '../src/kit-client.ts';
import { ORG_SYNC_ALERT, ORG_SYNC_CONCURRENCY, ORG_SYNC_RUN_MS, syncOrganizations } from '../src/org-sync.ts';
import { asPlatform, CLIENT_ID, CLIENT_SECRET, FakeKit, KIT_URL, ManualClock, memoryLogger } from './helpers.ts';

const database = useTestDatabase();
const ORGS = ['org_sync_a', 'org_sync_b', 'org_sync_c', 'org_sync_d', 'org_sync_e', 'org_sync_f'];

async function resetOrgs(at: Date): Promise<void> {
  await asPlatform(database, 'core', (db) => db.deleteFrom('core.orgs').where('id', 'like', 'org_sync_%').execute());
  for (const id of ORGS) await database.seedOrg(id, { name: `Old ${id}` });
  await asPlatform(database, 'core', (db) =>
    db.updateTable('core.orgs').set({ kit_synced_at: at, created_at: at }).where('id', 'like', 'org_sync_%').execute(),
  );
}

async function state(id: string) {
  return asPlatform(database, 'core', (db) =>
    db
      .selectFrom('core.orgs')
      .select(['name', 'kit_status', 'kit_status_at', 'kit_synced_at', 'operator_suspended_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
}

function setUp(options: { clientId?: string | undefined } = {}) {
  const clock = new ManualClock();
  const kit = new FakeKit();
  const { logger, lines } = memoryLogger();
  const client = createKitPlatformClient({
    kitUrl: KIT_URL,
    clientId: 'clientId' in options ? options.clientId : CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    fetch: kit.fetch,
    now: clock.now,
    timeoutMs: 50,
  });
  const run = () => syncOrganizations({ db: database.db, kit: client, logger, now: clock.now });
  return { clock, kit, lines, run };
}

const empty = { owners: [], billing_managers: [], call_readers: [] };

describe('the organization sync', () => {
  let started: Date;
  beforeEach(async () => {
    started = new ManualClock().now();
    await resetOrgs(started);
  });

  it('suspends only on an explicit suspended or deleted, and copies the name', async () => {
    const { clock, kit, run } = setUp();
    kit.organizations.set('org_sync_a', { name: 'Acme', status: 'active', ...empty });
    kit.organizations.set('org_sync_b', { name: 'Beta', status: 'suspended', ...empty });
    kit.organizations.set('org_sync_c', { name: 'Gone Co', status: 'deleted', ...empty });
    clock.advance(60_000);
    const outcomes = await run();
    expect(outcomes.get('org_sync_a')).toBe('renamed');
    expect(outcomes.get('org_sync_b')).toBe('status_changed');
    expect(outcomes.get('org_sync_c')).toBe('status_changed');
    expect(await state('org_sync_a')).toMatchObject({ name: 'Acme', kit_status: 'active', kit_synced_at: clock.now() });
    expect(await state('org_sync_b')).toMatchObject({
      name: 'Beta',
      kit_status: 'suspended',
      kit_status_at: clock.now(),
    });
    expect(await state('org_sync_c')).toMatchObject({ kit_status: 'deleted', kit_status_at: clock.now() });
    // The operator's own suspension is never the sync's.
    expect((await state('org_sync_b')).operator_suspended_at).toBeNull();
    // Active again on an explicit answer.
    kit.organizations.set('org_sync_b', { name: 'Beta', status: 'active', ...empty });
    clock.advance(60_000);
    await run();
    expect(await state('org_sync_b')).toMatchObject({ kit_status: 'active', kit_status_at: clock.now() });
  });

  it('never changes the status on a 404, an error, a timeout, a malformed answer or a kit that is down', async () => {
    const { clock, kit, run } = setUp();
    await asPlatform(database, 'core', (db) =>
      db.updateTable('core.orgs').set({ kit_status: 'suspended' }).where('id', '=', 'org_sync_f').execute(),
    );
    kit.organizations.set('org_sync_a', 'unknown');
    kit.organizations.set('org_sync_b', { fail: 500 });
    kit.organizations.set('org_sync_c', 'hang');
    kit.organizations.set('org_sync_d', 'malformed');
    kit.organizations.set('org_sync_e', { fail: 403 });
    kit.organizations.set('org_sync_f', 'unknown');
    clock.advance(60_000);
    const outcomes = await run();
    for (const id of ORGS) {
      expect(outcomes.get(id)).toBe('failed');
      const after = await state(id);
      expect(after.kit_status).toBe(id === 'org_sync_f' ? 'suspended' : 'active');
      expect(after.kit_synced_at).toEqual(started);
      expect(after.name).toBe(`Old ${id}`);
    }
    kit.down = true;
    expect([...(await run()).values()].every((outcome) => outcome === 'failed')).toBe(true);
    expect((await state('org_sync_a')).kit_status).toBe('active');
  });

  it('never changes anything without the client settings', async () => {
    const { run, lines } = setUp({ clientId: undefined });
    const outcomes = await run();
    expect([...outcomes.values()].every((outcome) => outcome === 'failed')).toBe(true);
    expect((await state('org_sync_a')).kit_status).toBe('active');
    expect(lines.some((line) => line.reason === 'not_configured')).toBe(true);
  });

  it('alerts the operator once 30 minutes have passed without a good read, never before', async () => {
    const { clock, kit, run, lines } = setUp();
    for (const id of ORGS) kit.organizations.set(id, { fail: 503 });
    clock.advance(KIT_SYNC.ORG_SYNC_ALERT_AFTER_MS - 1);
    await run();
    expect(lines.filter((line) => Object.values(line).includes(ORG_SYNC_ALERT))).toEqual([]);
    clock.advance(1);
    await run();
    const alerts = lines.filter((line) => Object.values(line).includes(ORG_SYNC_ALERT));
    expect(alerts.length).toBe(ORGS.length);
    expect(alerts[0]).toMatchObject({ level: 'error', alert: 'org_sync' });
    // A good read resets the clock.
    kit.organizations.set('org_sync_a', { name: 'Acme', status: 'active', ...empty });
    await run();
    const before = lines.length;
    clock.advance(60_000);
    await run();
    expect(
      lines
        .slice(before)
        .filter((line) => Object.values(line).includes(ORG_SYNC_ALERT) && line.org_id === 'org_sync_a'),
    ).toEqual([]);
  });

  it('reads the longest unread first, and goes on with the others when a run has no more time', async () => {
    const { clock, kit } = setUp();
    for (const id of ORGS) kit.organizations.set(id, { name: id, status: 'active', ...empty });
    await asPlatform(database, 'core', (db) =>
      db.updateTable('core.orgs').set({ kit_synced_at: null }).where('id', '=', 'org_sync_f').execute(),
    );
    const { logger } = memoryLogger();
    const client = createKitPlatformClient({
      kitUrl: KIT_URL,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      // Each read takes the whole run, so only the first ones are started.
      fetch: async (...request: Parameters<typeof kit.fetch>) => {
        const answer = await kit.fetch(...request);
        if (String(request[0]).includes('/organizations/')) {
          clock.advance(ORG_SYNC_RUN_MS);
        }
        return answer;
      },
      now: clock.now,
      timeoutMs: 5_000,
    });
    const run = () => syncOrganizations({ db: database.db, kit: client, logger, now: clock.now });
    const first = [...(await run()).keys()];
    expect(first.length).toBeLessThan(ORGS.length);
    expect(first.length).toBeLessThanOrEqual(ORG_SYNC_CONCURRENCY);
    expect(first).toContain('org_sync_f');
    const second = [...(await run()).keys()];
    expect(new Set([...first, ...second])).toEqual(new Set(ORGS));
  });

  it('runs every 5 minutes as one exclusive job that is never retried', () => {
    expect(syncOrgsJob.name).toBe('orgs.sync');
    expect(syncOrgsJob.schedules?.map((schedule) => schedule.cron)).toEqual(['*/5 * * * *']);
    expect(syncOrgsJob.retry.limit).toBe(0);
  });
});
