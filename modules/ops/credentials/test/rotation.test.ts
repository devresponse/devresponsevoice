// The monthly rotation of trunk termination passwords (12 "rotated monthly"; contracts Q250;
// QUESTIONS.md Q20): the carrier gets the new password through ensureTrunk by the trunk's name, and
// it becomes active only once the carrier holds it.

import { TOLL_FRAUD_CONTROLS } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { ROTATION_RESENDS, rotateAllTerminationsJob, rotateTerminationJob, rotationTiming } from '../src/jobs.ts';
import { ENSURE_TRUNK_RETRY_DELAYS_MS, type RotationDeps, rotateTermination } from '../src/rotation.ts';
import { scoped } from '../src/tables.ts';
import { TerminationStore } from '../src/termination.ts';
import { clearCredentials, type Harness, harness, servicesFor, silentLogger } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_rotation_a';
const DAY_MS = 86_400_000;
const ROTATION_MS = TOLL_FRAUD_CONTROLS.TERMINATION_CREDENTIAL_ROTATION_DAYS * DAY_MS;
const ORIGINATION = [{ uri: 'sip:engine.example.test', priority: 1 }];

beforeAll(async () => {
  await database.seedOrg(ORG);
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    await scoped(tx, (trx) => trx.deleteFrom('ops.termination_credentials').execute());
    await inModule(tx, 'core', (trx) => trx.deleteFrom('core.trunks').execute());
  });
  await clearCredentials(database);
});

interface Setup {
  h: Harness;
  secrets: TerminationStore;
  deps: RotationDeps;
}

/** The waits of the retries within a run, as the test's `sleep` saw them. */
let waits: number[] = [];

function setUp(): Setup {
  waits = [];
  const h = harness(database);
  const secrets = new TerminationStore({ db: database.db, keys: h.wrapper, now: h.clock.now });
  const deps: RotationDeps = {
    db: database.db as never,
    adapters: h.vendors.lookup,
    secrets,
    account: (id) => h.service.account(id),
    logger: silentLogger,
    sleep: async (ms) => {
      waits.push(ms);
    },
  };
  return { h, secrets, deps };
}

/** A trunk with termination at the carrier and in `trunks`, its first password active. */
async function trunk(
  s: Setup,
  options: { id: string; credentialId: string; orgId?: string; ref?: string | null },
): Promise<void> {
  const credential = await s.h.service.byId(options.credentialId as never);
  if (credential === null) throw new Error('no such credential');
  const carrier = s.h.vendors.carriers.twilio.bound({ credential });
  const first = await s.secrets.issue(options.id);
  const ref = await carrier.ensureTrunk({
    name: `trunk-${options.id}`,
    origination: ORIGINATION,
    termination:
      options.ref === null
        ? null
        : {
            credentialRef: options.ref ?? `cl-${options.id}`,
            username: first.username,
            password: first.password,
            geo: [...TOLL_FRAUD_CONTROLS.TERMINATION_GEO],
          },
  });
  await s.secrets.activate(options.id, first.version);
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.trunks')
        .values({
          id: options.id,
          org_id: options.orgId ?? null,
          carrier: 'twilio',
          carrier_trunk_id: ref.carrierTrunkId,
          termination_uri: ref.terminationUri,
          credential_id: options.credentialId,
          name: `trunk-${options.id}`,
          termination_credential_ref: options.ref === null ? null : (options.ref ?? `cl-${options.id}`),
        })
        .execute(),
    ),
  );
}

function atCarrier(s: Setup, name: string) {
  const found = s.h.vendors.carriers.twilio.trunks.find((candidate) => candidate.name === name);
  if (found === undefined) throw new Error(`no trunk ${name} at the carrier`);
  return found;
}

describe('the termination rotation (12 "rotated monthly")', () => {
  it("gives the carrier a new password by the trunk's name, keeps origination, then activates it", async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_ops', credentialId: 'env:twilio' });
    const before = await s.secrets.active('trk_ops');
    s.h.clock.advance(ROTATION_MS);
    expect(await s.secrets.dueForRotation(s.h.clock.now())).toEqual(['trk_ops']);
    expect(await rotateTermination(s.deps, 'trk_ops')).toBe('rotated');
    const after = await s.secrets.active('trk_ops');
    expect(after?.version).toBe(2);
    expect(after?.username).toBe(before?.username);
    expect(after?.password.reveal()).not.toBe(before?.password.reveal());
    const held = atCarrier(s, 'trunk-trk_ops');
    expect(held.termination).toEqual({
      credentialRef: 'cl-trk_ops',
      username: after?.username,
      password: after?.password.reveal(),
      geo: ['CA', 'US'],
    });
    expect(held.origination).toEqual(ORIGINATION);
    expect(await s.secrets.dueForRotation(s.h.clock.now())).toEqual([]);
  });

  it('tries ensureTrunk again within the run, and activates once the carrier answers', async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_ops', credentialId: 'env:twilio' });
    s.h.vendors.carriers.twilio.failNext('ensureTrunk', 'unavailable');
    expect(await rotateTermination(s.deps, 'trk_ops')).toBe('rotated');
    expect(waits).toEqual([ENSURE_TRUNK_RETRY_DELAYS_MS[0]]);
    expect((await s.secrets.active('trk_ops'))?.version).toBe(2);
    expect(atCarrier(s, 'trunk-trk_ops').termination?.password).toBe(
      (await s.secrets.active('trk_ops'))?.password.reveal(),
    );
  });

  it('keeps the old password active when the carrier keeps refusing, and tries again after the lease', async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_ops', credentialId: 'env:twilio' });
    const before = await s.secrets.active('trk_ops');
    for (let i = 0; i <= ENSURE_TRUNK_RETRY_DELAYS_MS.length; i += 1) {
      s.h.vendors.carriers.twilio.failNext('ensureTrunk', 'unavailable');
    }
    expect(await rotateTermination(s.deps, 'trk_ops')).toBe('carrier_failed');
    expect(waits).toEqual([...ENSURE_TRUNK_RETRY_DELAYS_MS]);
    expect((await s.secrets.active('trk_ops'))?.password.reveal()).toBe(before?.password.reveal());
    expect(atCarrier(s, 'trunk-trk_ops').termination?.password).toBe(before?.password.reveal());
    expect(await rotateTermination(s.deps, 'trk_ops')).toBe('busy');
    s.h.clock.advance(TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS);
    expect(await rotateTermination(s.deps, 'trk_ops')).toBe('rotated');
    expect(atCarrier(s, 'trunk-trk_ops').termination?.password).toBe(
      (await s.secrets.active('trk_ops'))?.password.reveal(),
    );
  });

  it("uses the organization's own account, and waits while it is not valid (Q202)", async () => {
    const s = setUp();
    const own = await s.h.service.save({
      orgId: ORG,
      vendor: 'twilio',
      accountSid: `AC${'5'.repeat(32)}`,
      apiKeySid: `SK${'5'.repeat(32)}`,
      apiKeySecret: 'x'.repeat(20),
      authToken: 'y'.repeat(20),
    });
    await trunk(s, { id: 'trk_org', credentialId: own.id, orgId: ORG });
    expect(atCarrier(s, 'trunk-trk_org').account).toBe(own.id);
    await s.h.service.setStatus(own.id, 'invalid');
    expect(await rotateTermination(s.deps, 'trk_org')).toBe('account_unavailable');
    expect((await s.secrets.active('trk_org'))?.version).toBe(1);
    await s.h.service.setStatus(own.id, 'valid');
    expect(await rotateTermination(s.deps, 'trk_org')).toBe('rotated');
    expect(atCarrier(s, 'trunk-trk_org').termination?.password).toBe(
      (await s.secrets.active('trk_org'))?.password.reveal(),
    );
  });

  it('skips a trunk without termination, and forgets the passwords of a trunk that is gone', async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_bare', credentialId: 'env:twilio', ref: null });
    expect(await rotateTermination(s.deps, 'trk_bare')).toBe('no_termination');
    await s.secrets.activate('trk_gone', (await s.secrets.issue('trk_gone')).version);
    expect(await rotateTermination(s.deps, 'trk_gone')).toBe('no_trunk');
    expect(await s.secrets.active('trk_gone')).toBeNull();
  });
});

describe('the rotation jobs', () => {
  it('sends one rotation per due trunk, oldest first, one per trunk at a time, and runs it', async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_old', credentialId: 'env:twilio' });
    s.h.clock.advance(DAY_MS);
    await trunk(s, { id: 'trk_new', credentialId: 'env:twilio' });
    s.h.clock.advance(ROTATION_MS);
    const services = servicesFor(database, s.h);
    services.domains.terminationSecrets = s.secrets;
    const sent: Array<{ data: unknown; key: string | undefined; startAfter?: Date }> = [];
    const context = (name: string, data: Record<string, string>) =>
      ({
        id: 'job_rotation',
        name,
        data,
        orgId: null,
        attempt: 1,
        signal: new AbortController().signal,
        logger: silentLogger,
        db: database.db,
        send: inModuleSend(
          async (_definition: unknown, sentData: unknown, options?: { singletonKey?: string; startAfter?: Date }) => {
            sent.push({
              data: sentData,
              key: options?.singletonKey,
              ...(options?.startAfter === undefined ? {} : { startAfter: options.startAfter }),
            });
            return 'sent';
          },
        ),
        services,
      }) as never;
    expect(rotateAllTerminationsJob.schedules).toHaveLength(1);
    expect(rotateTerminationJob.policy).toBe('stately');
    await rotateAllTerminationsJob.run(context(rotateAllTerminationsJob.name, {}));
    expect(sent).toEqual([
      { data: { trunkId: 'trk_old' }, key: 'trk_old' },
      { data: { trunkId: 'trk_new' }, key: 'trk_new' },
    ]);
    await rotateTerminationJob.run(context(rotateTerminationJob.name, { trunkId: 'trk_old' }));
    expect((await s.secrets.active('trk_old'))?.version).toBe(2);
  });

  it('sends a trunk the carrier keeps failing again once the lease has run out, a few times (Q20)', async () => {
    const s = setUp();
    await trunk(s, { id: 'trk_ops', credentialId: 'env:twilio' });
    s.h.clock.advance(ROTATION_MS);
    const services = servicesFor(database, s.h);
    services.domains.terminationSecrets = s.secrets;
    const sent: Array<{ data: unknown; key: string | undefined; startAfter: Date | undefined }> = [];
    const run = async (data: Record<string, unknown>) => {
      for (let i = 0; i <= ENSURE_TRUNK_RETRY_DELAYS_MS.length; i += 1) {
        s.h.vendors.carriers.twilio.failNext('ensureTrunk', 'timeout');
      }
      await rotateTerminationJob.run({
        id: 'job_rotation',
        name: rotateTerminationJob.name,
        data,
        orgId: null,
        attempt: 1,
        signal: new AbortController().signal,
        logger: silentLogger,
        db: database.db,
        send: inModuleSend(
          async (_definition: unknown, sentData: unknown, options?: { singletonKey?: string; startAfter?: Date }) => {
            sent.push({ data: sentData, key: options?.singletonKey, startAfter: options?.startAfter });
            return 'sent';
          },
        ),
        services,
      } as never);
    };
    const timing = rotationTiming.retryDelaysMs;
    rotationTiming.retryDelaysMs = ENSURE_TRUNK_RETRY_DELAYS_MS.map(() => 0);
    try {
      await run({ trunkId: 'trk_ops' });
      expect(sent).toEqual([
        {
          data: { trunkId: 'trk_ops', resend: 1 },
          key: 'trk_ops',
          startAfter: new Date(s.h.clock.now().getTime() + TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS + 60_000),
        },
      ]);
      sent.length = 0;
      s.h.clock.advance(TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS + 60_000);
      await run({ trunkId: 'trk_ops', resend: ROTATION_RESENDS });
      expect(sent).toEqual([]);
    } finally {
      rotationTiming.retryDelaysMs = timing;
    }
  });
});
