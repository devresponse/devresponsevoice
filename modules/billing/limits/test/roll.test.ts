// The cycle roll-over job (contracts Q236; review defect 38): every 5 minutes it finds the
// organizations whose cycle has ended and runs BillingLimits.rollCycle for each, so an organization
// isn't refused forever after its first month.

import type { CallId, CallTaskId, OrgId } from '@devresponse/voice-contracts';
import type { BillingLimitsAccountSeed } from '@devresponse/voice-contracts/suites';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { endedCycles, jobs, rollCycleJob, rollCyclesJob } from '../src/jobs.ts';
import { scoped } from '../src/tables.ts';
import { clearLimits, type Harness, harness, seedAccount, servicesFor, silentLogger } from './helpers.ts';

const database = useTestDatabase();
const ENDED = 'org_roll_ended';
const CURRENT = 'org_roll_current';

function seed(cycleStart: string, cycleEnd: string): BillingLimitsAccountSeed {
  return {
    state: 'managed',
    plan: { voiceMinutes: 10, textSegments: 5, transfers: 2, outbound: 'all', overage: null },
    cycleStart: new Date(cycleStart),
    cycleEnd: new Date(cycleEnd),
    cap: null,
    pastDueSince: null,
    paidUntil: null,
    overageAllowed: false,
    suspended: false,
    used: {
      allowanceSeconds: 600,
      overageSeconds: 0,
      ownKeySeconds: 0,
      outboundSeconds: 0,
      textSegments: 0,
      ownKeyTextSegments: 0,
      transfers: 0,
    },
  };
}

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
  h.clock.set('2026-12-15T17:03:00Z');
  await seedAccount(database, ENDED, seed('2026-11-15T17:00:00Z', '2026-12-15T17:00:00Z'));
  await seedAccount(database, CURRENT, seed('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z'));
});

function context<D>(
  name: string,
  data: D,
  orgId: OrgId | null,
  sent: Array<{ name: string; data: unknown; key?: string }>,
) {
  return {
    id: 'job_roll_1',
    name,
    data,
    orgId,
    attempt: 1,
    signal: new AbortController().signal,
    logger: silentLogger,
    db: database.db as never,
    send: inModuleSend(async (definition: { name: string }, sentData: unknown, options?: { singletonKey?: string }) => {
      sent.push({
        name: definition.name,
        data: sentData,
        ...(options?.singletonKey === undefined ? {} : { key: options.singletonKey }),
      });
      return 'sent';
    }) as never,
    services: servicesFor(database, h),
  };
}

describe('limits.roll_cycles and limits.roll_cycle (contracts Q236)', () => {
  it('runs every 5 minutes and sends one roll-over per organization whose cycle has ended', async () => {
    expect(rollCyclesJob.schedules?.[0]?.cron).toBe('*/5 * * * *');
    expect(jobs).toContain(rollCyclesJob);
    const sent: Array<{ name: string; data: unknown; key?: string }> = [];
    await rollCyclesJob.run(context(rollCyclesJob.name, {}, null, sent));
    expect(sent).toEqual([{ name: 'limits.roll_cycle', data: { orgId: ENDED }, key: ENDED }]);
  });

  it('opens the next cycle with its counters at zero, and the allowance is back', async () => {
    const before = await database.driver.inTransaction(ENDED, (tx) =>
      h.limits.checkInbound(tx, { paidBy: 'deployment' }),
    );
    expect(before).toEqual({ allowed: false, reason: 'out_of_minutes' });
    await rollCycleJob.run(context(rollCycleJob.name, { orgId: ENDED }, ENDED, []));
    const counters = await database.driver.inTransaction(ENDED, (tx) => h.limits.counters(tx));
    expect(counters).toMatchObject({
      cycleStart: new Date('2026-12-15T17:00:00Z'),
      cycleEnd: new Date('2027-01-15T17:00:00Z'),
      allowanceSeconds: 0,
    });
    expect(
      await database.driver.inTransaction(ENDED, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' })),
    ).toEqual({
      allowed: true,
      secondsLeft: 600,
    });
    // Nothing is left to roll; running it again changes nothing.
    expect(await endedCycles(database.db, h.clock.now())).toEqual([]);
    await rollCycleJob.run(context(rollCycleJob.name, { orgId: ENDED }, ENDED, []));
    expect((await database.driver.inTransaction(ENDED, (tx) => h.limits.counters(tx))).cycleStart).toEqual(
      new Date('2026-12-15T17:00:00Z'),
    );
  });
});

describe('counters across a roll-over (review item 33)', () => {
  /** The ended cycle's and the current cycle's period rows of ENDED, by cycle start. */
  async function periods(org: OrgId = ENDED): Promise<Record<string, { reserved: number; sms: number }>> {
    const rows = await database.driver.inTransaction(org, (tx) =>
      scoped(tx, (db) =>
        db.selectFrom('billing.periods').select(['cycle_start', 'reserved_seconds', 'sms_segments']).execute(),
      ),
    );
    return Object.fromEntries(
      rows.map((row) => [
        row.cycle_start.toISOString(),
        { reserved: Number(row.reserved_seconds), sms: Number(row.sms_segments) },
      ]),
    );
  }

  const OLD = '2026-11-15T17:00:00.000Z';
  const NEW = '2026-12-15T17:00:00.000Z';

  /** An organization with the allowance for two reservations, in the cycle that ends at NEW. */
  const ROOMY = 'org_roll_roomy';

  async function reserve(callId: string): Promise<void> {
    const reserved = await database.driver.inTransaction(ROOMY, (tx) =>
      h.limits.reserveOutbound(tx, {
        callId: callId as CallId,
        taskId: `task_${callId}` as CallTaskId,
        purpose: 'reminder',
        paidBy: 'org',
      }),
    );
    expect(reserved.reserved).toBe(true);
  }

  it('a call reserved before the roll-over takes its reservation off the cycle that counted it', async () => {
    const roomy = seed(OLD, NEW);
    await seedAccount(database, ROOMY, {
      ...roomy,
      plan: roomy.plan === null ? null : { ...roomy.plan, voiceMinutes: 100 },
      used: { ...roomy.used, allowanceSeconds: 0 },
    });
    h.clock.set('2026-12-15T16:50:00Z');
    await reserve('call_roll_before');
    h.clock.set('2026-12-15T17:03:00Z');
    await database.driver.inTransaction(ROOMY, (tx) => h.limits.rollCycle(tx));
    await reserve('call_roll_after');
    expect(await periods(ROOMY)).toEqual({ [OLD]: { reserved: 300, sms: 0 }, [NEW]: { reserved: 300, sms: 0 } });
    await database.driver.inTransaction(ROOMY, (tx) =>
      h.limits.countCall(tx, {
        callId: 'call_roll_before' as CallId,
        direction: 'outbound',
        paidBy: 'org',
        answered: true,
        rejected: false,
        billedSeconds: 60,
        transfersConnected: 0,
      }),
    );
    expect(await periods(ROOMY)).toEqual({ [OLD]: { reserved: 0, sms: 0 }, [NEW]: { reserved: 300, sms: 0 } });
  });

  it('a later count of a text counted before the roll-over moves that cycle’s counter, not the new one’s', async () => {
    h.clock.set('2026-12-15T16:59:00Z');
    const count = (segments: number) =>
      database.driver.inTransaction(ENDED, (tx) =>
        h.limits.countTextSegments(tx, { carrierMessageId: 'SM_roll', segments, paidBy: 'deployment' }),
      );
    await count(2);
    h.clock.set('2026-12-15T17:03:00Z');
    await database.driver.inTransaction(ENDED, (tx) => h.limits.rollCycle(tx));
    await count(3);
    expect(await periods()).toEqual({ [OLD]: { reserved: 0, sms: 3 }, [NEW]: { reserved: 0, sms: 0 } });
    await count(1);
    expect(await periods()).toEqual({ [OLD]: { reserved: 0, sms: 1 }, [NEW]: { reserved: 0, sms: 0 } });
  });
});
