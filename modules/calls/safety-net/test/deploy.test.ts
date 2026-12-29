// Deploying the safety net into each Twilio account, pointing its trunks at it and pushing its map
// (briefs Q24, Q25), against the fake Twilio cloud and the test database; then calling the deployed
// Function, from the source that was uploaded, with nothing of Voice running.

import { inModule, readDeadMansSwitches, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { accountRow, accountsInUse, deployAccount, FUNCTION_BUILD, pointTrunks } from '../src/accounts.ts';
import { FUNCTION_PATH, functionHash, functionSource, SYNC_NAMES } from '../src/function.ts';
import { mapSyncPass } from '../src/pass.ts';
import { clearAll, ownAccount, seedNumber, seedTrunk, setSafetyNet, type World, world } from './helpers.ts';

const database = useTestDatabase();
const A = 'org_safety_a';
const B = 'org_safety_b';
const NUM_A1 = '+15145550101';
const NUM_A2 = '+15145550102';
const NUM_B = '+15145550103';
const BACKUP = '+15145550150';
const CALLER = '+15145550190';
const OLD_URL = 'https://old-safety-net.example.test/safety-net';

let w: World;

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(A, { locale: 'en-CA' });
  await database.seedOrg(B, { locale: 'fr-CA' });
});

beforeEach(async () => {
  await clearAll(database);
  w = world(database);
  await setSafetyNet(database, A, { mode: 'forward', backup: BACKUP, locale: 'en-CA' });
  await setSafetyNet(database, B, { mode: 'voicemail', locale: 'fr-CA' });
});

/** The platform trunk with A's numbers, and B on its own Twilio account. */
async function twoAccounts() {
  const own = ownAccount(w, B, 2);
  await seedTrunk(database, w, {
    id: 'trk_platform',
    orgId: null,
    credential: w.platform,
    name: 'voice-platform',
    url: OLD_URL,
  });
  await seedTrunk(database, w, { id: 'trk_b', orgId: B, credential: own, name: 'voice-org-b', url: OLD_URL });
  await seedNumber(database, {
    id: 'num_a1',
    orgId: A,
    e164: NUM_A1,
    credentialId: 'env:twilio',
    trunkId: 'trk_platform',
  });
  await seedNumber(database, {
    id: 'num_a2',
    orgId: A,
    e164: NUM_A2,
    credentialId: 'env:twilio',
    trunkId: 'trk_platform',
  });
  await seedNumber(database, { id: 'num_b', orgId: B, e164: NUM_B, credentialId: own.id, trunkId: 'trk_b' });
  return own;
}

async function trunkUrl(id: string): Promise<string | null> {
  return withPlatform(database.db, (tx) =>
    inModule(tx, 'core', async (trx) => {
      const row = await trx
        .selectFrom('core.trunks')
        .select('disaster_recovery_url')
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return row.disaster_recovery_url;
    }),
  );
}

/** Runs passes of the map sync, deploying in between as the deploy job would. */
async function settle() {
  const deploys: string[] = [];
  await mapSyncPass(w.deps, async (id) => {
    deploys.push(id);
  });
  for (const id of deploys) await deployAccount(w.deps, id);
  return mapSyncPass(w.deps, async () => {});
}

describe('the accounts', () => {
  it('are every Twilio account holding a Voice trunk or number', async () => {
    const own = await twoAccounts();
    await seedNumber(database, {
      id: 'num_tx',
      orgId: A,
      e164: '+15145550104',
      credentialId: 'env:telnyx',
      trunkId: null,
      carrier: 'telnyx',
    });
    expect(await accountsInUse(w.deps)).toEqual([own.id, 'env:twilio'].sort());
  });
});

describe('deployAccount', () => {
  it('creates a protected Function with its own Sync map and list in the account, once', async () => {
    await twoAccounts();
    const row = await deployAccount(w.deps, 'env:twilio');
    const account = w.cloud.account(w.platform);
    expect(account.syncServices.size).toBe(1);
    expect([...account.sync.maps.keys()]).toEqual([SYNC_NAMES.map]);
    expect([...account.sync.lists.keys()]).toEqual([SYNC_NAMES.list]);
    expect(account.services.size).toBe(1);
    const service = account.service;
    expect(service.includeCredentials).toBe(true);
    const [fn] = service.functions.values();
    const [version] = fn?.versions.values() ?? [];
    expect(version).toMatchObject({ path: FUNCTION_PATH, visibility: 'protected', content: functionSource });
    const [build] = service.builds.values();
    expect(build).toMatchObject({ runtime: FUNCTION_BUILD.runtime, dependencies: FUNCTION_BUILD.dependencies });
    expect(row.url).toBe(`https://${row.domain_name}${FUNCTION_PATH}`);
    expect(row.function_hash).toBe(functionHash);

    // Again: nothing new is built or deployed while the code is the same.
    const before = w.cloud.requests.length;
    await deployAccount(w.deps, 'env:twilio');
    const writes = w.cloud.requests.slice(before).filter((r) => r.method !== 'GET');
    expect(writes.map((r) => new URL(r.url).pathname).filter((p) => !/\/(Maps|Lists)$/.test(p))).toEqual([]);
    const [environment] = service.environments.values();
    expect(environment?.deployments).toBe(1);
  });

  it('deploys again when the code changed, and picks up a deployment that stopped half way', async () => {
    await twoAccounts();
    w.cloud.failNext(/POST https:\/\/serverless\.twilio\.com\/v1\/Services\/[^/]+\/Builds$/);
    await expect(deployAccount(w.deps, 'env:twilio')).rejects.toThrow();
    const half = await accountRow(w.deps, 'env:twilio');
    expect(half?.service_sid).not.toBeNull();
    expect(half?.deployed_at).toBeNull();
    await deployAccount(w.deps, 'env:twilio');
    expect(w.cloud.account(w.platform).services.size).toBe(1);
    expect(w.cloud.account(w.platform).syncServices.size).toBe(1);

    await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx.updateTable('calls.safety_net_accounts').set({ function_hash: 'older' }).execute(),
      ),
    );
    await deployAccount(w.deps, 'env:twilio');
    const [environment] = w.cloud.account(w.platform).service.environments.values();
    expect(environment?.deployments).toBe(2);
  });

  it('fails when Twilio fails the build, and waits for a slow one', async () => {
    await twoAccounts();
    w.cloud.failBuilds = true;
    await expect(deployAccount(w.deps, 'env:twilio')).rejects.toThrow(/failed at Twilio/);
    w.cloud.failBuilds = false;
    w.cloud.buildPolls = 5;
    await deployAccount(w.deps, 'env:twilio');
    expect((await accountRow(w.deps, 'env:twilio'))?.deployed_at).not.toBeNull();
  });
});

describe('pointTrunks', () => {
  it("points each trunk at its own account's safety net, as a patch, and records the URL", async () => {
    const own = await twoAccounts();
    const platformRow = await deployAccount(w.deps, 'env:twilio');
    const ownRow = await deployAccount(w.deps, own.id);
    expect(platformRow.url).not.toBe(ownRow.url);
    expect(await pointTrunks(w.deps, platformRow)).toBe(1);
    expect(await pointTrunks(w.deps, ownRow)).toBe(1);
    expect(await trunkUrl('trk_platform')).toBe(platformRow.url);
    expect(await trunkUrl('trk_b')).toBe(ownRow.url);
    const atCarrier = Object.fromEntries(w.carrier.trunks.map((t) => [t.name, t]));
    expect(atCarrier['voice-platform']?.disasterRecoveryUrl).toBe(platformRow.url);
    expect(atCarrier['voice-org-b']?.disasterRecoveryUrl).toBe(ownRow.url);
    // The patch kept the origination.
    expect(atCarrier['voice-org-b']?.origination).toEqual([{ uri: 'sip:voice-org-b@sip.example.com', priority: 0 }]);
    // Nothing left to change.
    expect(await pointTrunks(w.deps, ownRow)).toBe(0);
  });
});

describe('the map sync', () => {
  it("asks for a deployment, then pushes each account's numbers with their organization's settings", async () => {
    const own = await twoAccounts();
    const first = await mapSyncPass(w.deps, async () => {});
    expect(first.deploysRequested.sort()).toEqual([own.id, 'env:twilio'].sort());
    await settle();
    expect(Object.fromEntries(w.cloud.account(w.platform).sync.map(SYNC_NAMES.map))).toEqual({
      [NUM_A1]: { mode: 'forward', backup: BACKUP, language: 'en' },
      [NUM_A2]: { mode: 'forward', backup: BACKUP, language: 'en' },
    });
    expect(Object.fromEntries(w.cloud.account(own).sync.map(SYNC_NAMES.map))).toEqual({
      [NUM_B]: { mode: 'voicemail', backup: null, language: 'fr' },
    });
    const row = await accountRow(w.deps, own.id);
    expect(row?.map_checked_at?.toISOString()).toBe(w.clock.now().toISOString());
    expect(await trunkUrl('trk_b')).toBe(row?.url);
  });

  it('writes only what changed, within a minute of the change', async () => {
    await twoAccounts();
    await settle();
    const before = w.cloud.requests.length;
    w.clock.advance(60_000);
    await mapSyncPass(w.deps, async () => {});
    expect(w.cloud.requests.slice(before).filter((r) => r.method !== 'GET')).toEqual([]);

    await setSafetyNet(database, A, { mode: 'message', locale: 'fr-CA' });
    await withOrg(database.db, A, (tx) =>
      inModule(tx, 'core', (trx) => trx.deleteFrom('core.phone_numbers').where('id', '=', 'num_a2').execute()),
    );
    w.clock.advance(60_000);
    const mark = w.cloud.requests.length;
    await mapSyncPass(w.deps, async () => {});
    const writes = w.cloud.requests.slice(mark).filter((r) => r.method !== 'GET');
    expect(
      writes.map((r) => `${r.method} ${decodeURIComponent(new URL(r.url).pathname.split('/').pop() ?? '')}`),
    ).toEqual([`POST ${NUM_A1}`, `DELETE ${NUM_A2}`]);
    expect(Object.fromEntries(w.cloud.account(w.platform).sync.map(SYNC_NAMES.map))).toEqual({
      [NUM_A1]: { mode: 'message', backup: null, language: 'fr' },
    });
  });

  it('rewrites every item once a day, putting back a map changed by hand', async () => {
    await twoAccounts();
    await settle();
    const map = w.cloud.account(w.platform).sync.map(SYNC_NAMES.map);
    map.set(NUM_A1, { mode: 'message', backup: null, language: 'en' });
    map.set('+15145550199', { mode: 'forward', backup: CALLER, language: 'en' });
    w.clock.advance(60_000);
    await mapSyncPass(w.deps, async () => {});
    expect(map.get(NUM_A1)).toEqual({ mode: 'message', backup: null, language: 'en' });
    w.clock.advance(86_400_000);
    await mapSyncPass(w.deps, async () => {});
    expect(map.get(NUM_A1)).toEqual({ mode: 'forward', backup: BACKUP, language: 'en' });
    expect(map.has('+15145550199')).toBe(false);
  });

  it("keeps the last confirmation when a push fails, tries again next minute, and doesn't stop other accounts", async () => {
    const own = await twoAccounts();
    await settle();
    const checked = (await accountRow(w.deps, 'env:twilio'))?.map_checked_at;
    await setSafetyNet(database, A, { mode: 'voicemail' });
    w.clock.advance(60_000);
    w.cloud.failNext(/POST https:\/\/sync\.twilio\.com\/.*Items\/%2B15145550101$/);
    const pass = await mapSyncPass(w.deps, async () => {});
    expect(pass.failed).toEqual(['env:twilio']);
    expect((await accountRow(w.deps, 'env:twilio'))?.map_checked_at).toEqual(checked);
    expect((await accountRow(w.deps, own.id))?.map_checked_at?.getTime()).toBe(w.clock.now().getTime());
    expect(w.log.lines.some((l) => l.level === 'error' && l.credential_id === 'env:twilio')).toBe(true);
    w.clock.advance(60_000);
    expect((await mapSyncPass(w.deps, async () => {})).failed).toEqual([]);
    expect(w.cloud.account(w.platform).sync.map(SYNC_NAMES.map).get(NUM_A1)).toMatchObject({ mode: 'voicemail' });
  });
});

describe("the map sync's dead man's switch", () => {
  it("reports the age of the oldest account's confirmed map, by the database's clock", async () => {
    const own = await twoAccounts();
    await settle();
    // Both maps were confirmed at the fake clock's time; make the platform's 7 minutes old and own's fresh.
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', async (db) => {
        await db
          .updateTable('calls.safety_net_accounts')
          .set({ map_checked_at: sql<Date>`clock_timestamp() - interval '7 minutes'` })
          .where('credential_id', '=', 'env:twilio')
          .execute();
        await db
          .updateTable('calls.safety_net_accounts')
          .set({ map_checked_at: sql<Date>`clock_timestamp()` })
          .where('credential_id', '=', own.id)
          .execute();
      }),
    );
    const { oldestMapAgeMs } = await import('../src/pass.ts');
    const age = await oldestMapAgeMs(database.db, ['env:twilio', own.id]);
    expect(age).toBeGreaterThan(6.9 * 60_000);
    expect(age).toBeLessThan(7.5 * 60_000);
    // A pass that confirms neither (every push fails) reports that age.
    w.clock.advance(60_000);
    await setSafetyNet(database, A, { mode: 'voicemail' });
    await setSafetyNet(database, B, { mode: 'message' });
    for (let i = 0; i < 4; i++) w.cloud.failNext(/POST https:\/\/sync\.twilio\.com\/.*\/Items\//);
    await mapSyncPass(w.deps, async () => {});
    const report = (await readDeadMansSwitches(database.db)).find((r) => r.name === 'safety_net_map');
    expect(report?.ageMs).toBeGreaterThan(6.9 * 60_000);
    expect(report?.sinceMs).toBeLessThan(60_000);
  });

  it('beats with age 0 when no account is in use', async () => {
    await mapSyncPass(w.deps, async () => {});
    const report = (await readDeadMansSwitches(database.db)).find((r) => r.name === 'safety_net_map');
    expect(report?.ageMs).toBe(0);
  });
});

describe('the deployed safety net, with Voice stopped', () => {
  it('answers each number from the map alone, in each account', async () => {
    const own = await twoAccounts();
    await settle();
    const platformRow = await accountRow(w.deps, 'env:twilio');
    const ownRow = await accountRow(w.deps, own.id);
    // From here on nothing of Voice runs: only Twilio's side.
    const platform = w.cloud.runtime(platformRow?.url as string);
    const forward = await platform.invoke({ CallSid: 'CA1', To: NUM_A1, From: CALLER });
    expect(forward.verbs.map((v) => v.verb)).toEqual(['Dial']);
    expect(forward.verbs[0]).toMatchObject({ text: BACKUP, attributes: { callerId: CALLER } });

    const orgB = w.cloud.runtime(ownRow?.url as string);
    const voicemail = await orgB.invoke({ CallSid: 'CA2', To: NUM_B, From: CALLER });
    expect(voicemail.verbs.map((v) => v.verb)).toEqual(['Say', 'Record', 'Say', 'Hangup']);
    expect(voicemail.verbs[0]?.attributes.language).toBe('fr-CA');

    // B's number isn't in the platform account's map: the bilingual voicemail.
    const unknown = await platform.invoke({ CallSid: 'CA3', To: NUM_B, From: CALLER });
    expect(unknown.verbs.filter((v) => v.verb === 'Say').length).toBe(4);
  });
});
