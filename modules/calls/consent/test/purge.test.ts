// The nightly purge of expired do-not-call entries (12; L-2; contracts Q161) and its count of rows no
// key can find (briefs QUESTIONS.md Q39), directly and through the job as the runner calls it.

import { Buffer } from 'node:buffer';
import type { CallContext } from '@devresponse/voice-contracts';
import { createLogger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { doNotCallPurgeJob } from '../src/jobs.ts';
import { kidsOf } from '../src/keys.ts';
import { PURGE_BATCH, purgeDoNotCall, UNKNOWN_KEY_ALERT } from '../src/purge.ts';
import type { ConsentTables } from '../src/tables.ts';
import { servicesFor } from './api-harness.ts';
import { clearConsent, ensureOrg, type Harness, harness, seedScrub } from './helpers.ts';

type Db = ConsentTables & VoiceDatabase;

const database = useTestDatabase();
const ORG_A = 'org_cons_purge_a';
const ORG_B = 'org_cons_purge_b';
const JANE = '+15145550141';
const JOHN = '+15145550142';
const PAT = '+15145550143';
const NOW = new Date('2026-12-07T15:00:00Z');
const API = { kind: 'api', ref: 'usr_cons_purge' } as const;

let h: Harness;

function memoryLogger() {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

function inbound(callId: string, phone: string): CallContext {
  return { orgId: ORG_A, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone, keypad: true };
}

async function rows(table: 'do_not_call' | 'dncl_scrubs') {
  return withPlatform(database.db, (tx) => platformDb<Db>(tx).selectFrom(table).selectAll().execute());
}

beforeEach(async () => {
  await database.ready();
  await clearConsent(database);
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  h = harness();
  h.clock.set(NOW);
});

describe('purgeDoNotCall', () => {
  it("deletes every organization's entries whose year has ended, keeps the rest, and never touches consent records", async () => {
    await withOrg(database.db, ORG_A, (tx) =>
      h.consent.recordFromCall(tx, inbound('call_purge_1', JANE), {
        channel: 'voice',
        purpose: 'any',
        status: 'withdrawn',
        wording: 'Caller: "Stop calling me."',
      }),
    );
    await withOrg(database.db, ORG_B, (tx) => h.consent.addDoNotCall(tx, { phone: JOHN, source: API }));
    h.clock.advance(60_000);
    await withOrg(database.db, ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: PAT, source: API }));
    const yearLater = new Date('2027-12-07T15:00:00Z');
    const { logger, lines } = memoryLogger();

    const before = await purgeDoNotCall(database.db, {
      now: new Date(yearLater.getTime() - 1),
      kids: kidsOf(h.keys),
      logger,
    });
    expect(before.expired).toBe(0);
    expect(await rows('do_not_call')).toHaveLength(3);

    const at = await purgeDoNotCall(database.db, { now: yearLater, kids: kidsOf(h.keys), logger });
    expect(at).toEqual({ expired: 2, unknownKeyEntries: 0, unknownKeyScrubs: 0 });
    const left = await rows('do_not_call');
    expect(left).toHaveLength(1);
    expect(left[0]?.org_id).toBe(ORG_A);
    h.clock.set(yearLater);
    expect(await withOrg(database.db, ORG_A, (tx) => h.consent.doNotCall(tx, PAT))).not.toBeNull();
    expect(await withOrg(database.db, ORG_A, (tx) => h.consent.history(tx, JANE))).toHaveLength(1);
    expect(await withOrg(database.db, ORG_A, (tx) => h.consent.optedOut(tx, JANE))).toBe(true);
    expect(lines.filter((line) => line.level === 'error')).toEqual([]);
  });

  it('deletes in batches until none is left', async () => {
    const expiresAt = new Date(NOW.getTime() - 1_000);
    const values = Array.from({ length: PURGE_BATCH + 5 }, (_, i) => {
      const hmac = Buffer.alloc(32);
      hmac.writeUInt32BE(i);
      return {
        org_id: ORG_A,
        e164_hmac: hmac,
        key_id: 'k1',
        source_kind: 'api',
        source_ref: 'usr_bulk',
        at: new Date(expiresAt.getTime() - 86_400_000),
        expires_at: expiresAt,
      };
    });
    await withPlatform(database.db, (tx) => platformDb<Db>(tx).insertInto('do_not_call').values(values).execute());
    const result = await purgeDoNotCall(database.db, { now: NOW, kids: ['k1'], logger: memoryLogger().logger });
    expect(result.expired).toBe(PURGE_BATCH + 5);
    expect(await rows('do_not_call')).toEqual([]);
  });

  it('counts rows under a kid no longer in the keys and logs one error line with a fixed message, never a number', async () => {
    await withOrg(database.db, ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    await seedScrub(database, h, ORG_A, JANE, { checkedAt: new Date(NOW.getTime() - 86_400_000), listed: true });
    h.rotate();
    await withOrg(database.db, ORG_B, (tx) => h.consent.addDoNotCall(tx, { phone: JOHN, source: API }));
    const { logger, lines } = memoryLogger();

    await purgeDoNotCall(database.db, { now: NOW, kids: kidsOf(h.keys), logger });
    expect(lines.filter((line) => line.level === 'error')).toEqual([]);

    const result = await purgeDoNotCall(database.db, { now: NOW, kids: ['k2'], logger });
    expect(result).toEqual({ expired: 0, unknownKeyEntries: 1, unknownKeyScrubs: 1 });
    const errors = lines.filter((line) => line.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ msg: UNKNOWN_KEY_ALERT, entries: 1, scrubs: 1 });
    expect(JSON.stringify(lines)).not.toContain('5550141');
  });
});

describe('consent.do_not_call_purge', () => {
  it('runs nightly as the platform, with the keys of the service the server wired', async () => {
    expect(doNotCallPurgeJob.schedules).toEqual([{ cron: '53 3 * * *', tz: 'UTC', data: {} }]);
    await withOrg(database.db, ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    h.clock.set(new Date('2027-12-08T03:53:00Z'));
    const { logger, lines } = memoryLogger();
    await doNotCallPurgeJob.run({
      id: 'job_1',
      name: doNotCallPurgeJob.name,
      data: {},
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger,
      db: database.db,
      send: async () => null,
      services: servicesFor(database, h),
    });
    expect(await rows('do_not_call')).toEqual([]);
    expect(lines.filter((line) => line.level === 'error')).toEqual([]);
  });

  it('fails when the consent service is not this package’s, rather than purge with no keys', async () => {
    const services = servicesFor(database, h, { consent: {} as never });
    await expect(
      doNotCallPurgeJob.run({
        id: 'job_2',
        name: doNotCallPurgeJob.name,
        data: {},
        orgId: null,
        attempt: 1,
        signal: new AbortController().signal,
        logger: memoryLogger().logger,
        db: database.db,
        send: async () => null,
        services,
      }),
    ).rejects.toThrow('createConsentService');
  });
});
