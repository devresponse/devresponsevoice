// The cycle roll-over job (contracts Q236; review defect 38): every 5 minutes it finds the
// organizations whose cycle has ended and runs BillingLimits.rollCycle for each, so an organization
// isn't refused forever after its first month.

import type { OrgId } from '@devresponse/voice-contracts';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { endedCycles, jobs, rollCycleJob, rollCyclesJob } from '../src/jobs.ts';
import {
  accountSeed,
  clearLimits,
  type Harness,
  harness,
  managedFor,
  seedAccount,
  servicesFor,
  silentLogger,
} from './helpers.ts';

const database = useTestDatabase();
const ENDED = 'org_roll_ended';
const CURRENT = 'org_roll_current';

/** A managed organization with 100 credits a month, all used, in this month. */
const seed = (cycleStart: string, cycleEnd: string) =>
  accountSeed({
    state: 'managed',
    managed: managedFor(100),
    paidUntil: null,
    cycleStart: new Date(cycleStart),
    cycleEnd: new Date(cycleEnd),
    remainingMilli: 0,
    usedMilli: 100_000,
  });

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

  it('opens the next month with its counters at zero, and its credits are there', async () => {
    const before = await database.driver.inTransaction(ENDED, (tx) =>
      h.limits.checkInbound(tx, { paidBy: 'deployment' }),
    );
    expect(before).toEqual({ allowed: false, reason: 'out_of_minutes' });
    await rollCycleJob.run(context(rollCycleJob.name, { orgId: ENDED }, ENDED, []));
    const counters = await database.driver.inTransaction(ENDED, (tx) => h.limits.counters(tx));
    expect(counters).toMatchObject({
      cycleStart: new Date('2026-12-15T17:00:00Z'),
      cycleEnd: new Date('2027-01-15T17:00:00Z'),
      usedMilli: 0,
      remainingMilli: 100_000,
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
