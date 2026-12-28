// The evaluator: one copy at a time by the lease; the job_queue and wal_archive switches it reports;
// every dead man's switch firing and resolving, with its pages; pages owed until sent; and the
// heartbeat only after a run in which every page went out.

import { DEAD_MANS_SWITCH_NAMES, DEAD_MANS_SWITCHES } from '@devresponse/voice-contracts';
import { platformDb, readDeadMansSwitches, reportDeadMansSwitch, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  createEvaluator,
  EVALUATOR,
  jobQueueAgeMs,
  pageSubject,
  RESOLVE_AFTER_MS,
  readAlerts,
  switchCondition,
} from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';
import { fakeWorld, memoryLogger, PAGE_TO, settings, testClock } from './helpers.ts';

const database = useTestDatabase();
const MINUTE_MS = 60_000;
const ALL_BUT = (keep: string[]) => DEAD_MANS_SWITCH_NAMES.filter((name) => !keep.includes(name));

beforeEach(async () => {
  await database.ready();
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    await q.deleteFrom('observability_alerts').execute();
    await q.deleteFrom('observability_evaluator').execute();
    await sql`delete from dead_mans_switches`.execute(q);
  });
});

/** Moves a switch's last report into the past by the database's clock. */
async function reportedAgo(name: string, ms: number) {
  await withPlatform(database.db, (tx) =>
    sql`update dead_mans_switches set reported_at = now() - ${`${ms} milliseconds`}::interval where name = ${name}`.execute(
      platformDb(tx),
    ),
  );
}

describe('switchCondition', () => {
  const now = new Date('2030-01-01T12:00:00Z');
  const report = (sinceMs: number, ageMs = 0) => ({
    name: 'job_queue',
    ageMs,
    sinceMs,
    reportedAt: new Date(now.getTime() - sinceMs),
  });
  const spec = DEAD_MANS_SWITCHES.job_queue;

  it('waits for a switch that never reported until the evaluator has run its staleAfterMs', () => {
    const early = switchCondition('job_queue', undefined, {
      now,
      firstRunAt: new Date(now.getTime() - spec.staleAfterMs + 1),
    });
    expect(early.firing).toBe(false);
    const late = switchCondition('job_queue', undefined, {
      now,
      firstRunAt: new Date(now.getTime() - spec.staleAfterMs),
    });
    expect(late.firing).toBe(true);
    expect(late.summary).toContain('never reported');
  });

  it('fires on a report older than staleAfterMs, or an age past maxAgeMs; a beat has no age limit', () => {
    const at = { now, firstRunAt: new Date(0) };
    expect(switchCondition('job_queue', report(spec.staleAfterMs), at).firing).toBe(false);
    expect(switchCondition('job_queue', report(spec.staleAfterMs + 1), at).firing).toBe(true);
    expect(switchCondition('job_queue', report(0, spec.maxAgeMs), at).firing).toBe(false);
    expect(switchCondition('job_queue', report(0, spec.maxAgeMs + 1), at)).toMatchObject({
      key: 'switch:job_queue',
      firing: true,
      runbook: 'docs/runbooks/dead-mans-switches.md#job-queue',
    });
    expect(
      switchCondition('lease_sweeper', { ...report(0, 10 * 24 * 3_600_000), name: 'lease_sweeper' }, at).firing,
    ).toBe(false);
  });
});

describe('jobQueueAgeMs', () => {
  const queue = (ready: number, oldestReadySeconds: number | null) => ({
    name: 'q',
    ready,
    deferred: 0,
    active: 0,
    failed: 0,
    oldestReadySeconds,
  });

  it('is the largest wait in milliseconds, 0 with nothing ready, null when nothing was measured', () => {
    expect(jobQueueAgeMs([])).toBeNull();
    expect(jobQueueAgeMs([queue(0, null)])).toBe(0);
    expect(jobQueueAgeMs([queue(3, null)])).toBeNull();
    expect(jobQueueAgeMs([queue(3, null), queue(1, 42), queue(0, null)])).toBe(42_000);
  });
});

describe('the evaluator', () => {
  it('runs in one copy at a time; another takes over once the lease lapses or is given up', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    const off = settings({ OBSERVABILITY_SWITCHES_OFF: [...DEAD_MANS_SWITCH_NAMES] });
    const first = createEvaluator({ services: world.services, copyId: 'copy_a', settings: off });
    const second = createEvaluator({ services: world.services, copyId: 'copy_b', settings: off });
    expect((await first.runOnce()).held).toBe(true);
    expect((await second.runOnce()).held).toBe(false);
    clock.advance(MINUTE_MS);
    expect((await first.runOnce()).held).toBe(true);
    clock.advance(EVALUATOR.LEASE_MS - 1);
    expect((await second.runOnce()).held).toBe(false);
    clock.advance(1);
    expect((await second.runOnce()).held).toBe(true);
    expect((await first.runOnce()).held).toBe(false);
    await second.stop();
    expect((await first.runOnce()).held).toBe(true);
  });

  it('reports job_queue from the jobs metrics, and wal_archive only once the database archived', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    world.queues.push({ name: 'a', ready: 2, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 75 });
    const evaluator = createEvaluator({ services: world.services, settings: settings() });
    const run = await evaluator.runOnce();
    // The test database archives nothing, so wal_archive has nothing to report.
    expect(run.ownSwitches).toEqual({ job_queue: 'reported', wal_archive: 'unmeasured' });
    const reports = await readDeadMansSwitches(database.db);
    expect(reports.map((report) => [report.name, report.ageMs])).toEqual([['job_queue', 75_000]]);

    const quiet = createEvaluator({
      services: world.services,
      settings: settings({ OBSERVABILITY_SWITCHES_OFF: ['job_queue', 'wal_archive'] }),
    });
    clock.advance(EVALUATOR.LEASE_MS);
    expect((await quiet.runOnce()).ownSwitches).toEqual({ job_queue: 'off', wal_archive: 'off' });
  });

  for (const name of DEAD_MANS_SWITCH_NAMES) {
    it(`pages when the ${name} switch fires, and again when it resolves`, async () => {
      const clock = testClock();
      const world = fakeWorld(database.db, clock.now);
      const evaluator = createEvaluator({
        services: world.services,
        settings: settings({ OBSERVABILITY_PAGE_EMAILS: PAGE_TO, OBSERVABILITY_SWITCHES_OFF: ALL_BUT([name]) }),
      });
      const spec = DEAD_MANS_SWITCHES[name];
      await reportDeadMansSwitch(database.db, name, 0);
      let run = await evaluator.runOnce();
      expect(run.firing).toEqual([]);

      // The work stops: its last report goes stale.
      await reportedAgo(name, spec.staleAfterMs + 1_000);
      clock.advance(MINUTE_MS);
      run = await evaluator.runOnce();
      expect(run.firing).toEqual([`switch:${name}`]);
      expect(run.pagesSent).toBe(1);
      const [fired] = world.mails();
      expect(fired?.subject).toBe(pageSubject(`switch:${name}`));
      expect(fired?.to).toEqual(PAGE_TO);
      expect(fired?.text).toContain(`FIRING since ${clock.now().toISOString()}`);
      expect(fired?.text).toContain(`docs/runbooks/dead-mans-switches.md#${name.replaceAll('_', '-')}`);

      // Still firing next minute: no second page.
      clock.advance(MINUTE_MS);
      run = await evaluator.runOnce();
      expect(run.pagesSent).toBe(0);

      // It reports again; it resolves after RESOLVE_AFTER_MS of quiet, with a page under the same subject.
      await reportDeadMansSwitch(database.db, name, 0);
      clock.advance(MINUTE_MS);
      run = await evaluator.runOnce();
      expect(run.firing).toEqual([]);
      expect(run.pagesSent).toBe(0);
      clock.advance(RESOLVE_AFTER_MS);
      await reportDeadMansSwitch(database.db, name, 0);
      run = await evaluator.runOnce();
      expect(run.pagesSent).toBe(1);
      const resolved = world.mails()[1];
      expect(resolved?.subject).toBe(pageSubject(`switch:${name}`));
      expect(resolved?.text).toMatch(/^RESOLVED at /);
      expect((await readAlerts(database.db))[0]).toMatchObject({ key: `switch:${name}`, firing: false });
    });
  }

  it('pages when a report ages past maxAgeMs, and a switch that never reported after its staleAfterMs', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    const evaluator = createEvaluator({
      services: world.services,
      settings: settings({
        OBSERVABILITY_PAGE_EMAILS: PAGE_TO,
        OBSERVABILITY_SWITCHES_OFF: ALL_BUT(['search_outbox', 'lease_sweeper']),
      }),
    });
    await reportDeadMansSwitch(database.db, 'search_outbox', DEAD_MANS_SWITCHES.search_outbox.maxAgeMs + 1);
    let run = await evaluator.runOnce();
    expect(run.firing).toEqual(['switch:search_outbox']);
    clock.advance(DEAD_MANS_SWITCHES.lease_sweeper.staleAfterMs);
    run = await evaluator.runOnce();
    expect(run.firing).toEqual(['switch:lease_sweeper', 'switch:search_outbox']);
    expect(world.mails().map((mail) => mail.subject)).toEqual([
      pageSubject('switch:search_outbox'),
      pageSubject('switch:lease_sweeper'),
    ]);
  });

  it('a condition back on before RESOLVE_AFTER_MS keeps the alert firing, with no new page', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    const evaluator = createEvaluator({
      services: world.services,
      settings: settings({ OBSERVABILITY_PAGE_EMAILS: PAGE_TO, OBSERVABILITY_SWITCHES_OFF: ALL_BUT(['job_queue']) }),
    });
    world.queues.push({ name: 'a', ready: 1, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 11 * 60 });
    expect((await evaluator.runOnce()).firing).toEqual(['switch:job_queue']);
    world.queues[0] = { name: 'a', ready: 0, deferred: 0, active: 0, failed: 0, oldestReadySeconds: null };
    clock.advance(MINUTE_MS);
    expect((await evaluator.runOnce()).firing).toEqual([]);
    world.queues[0] = { name: 'a', ready: 1, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 11 * 60 };
    clock.advance(RESOLVE_AFTER_MS);
    expect((await evaluator.runOnce()).firing).toEqual(['switch:job_queue']);
    expect(world.mails()).toHaveLength(1);
  });

  it('keeps a page owed while the mailers fail, sends it later, and requests the heartbeat only then', async () => {
    const clock = testClock();
    const { logger, lines } = memoryLogger();
    const world = fakeWorld(database.db, clock.now, { logger });
    const heartbeats: string[] = [];
    const url = ['https://heartbeat.example.test', 'ping', 'token-part'].join('/');
    const evaluator = createEvaluator({
      services: world.services,
      settings: settings({
        OBSERVABILITY_PAGE_EMAILS: PAGE_TO,
        OBSERVABILITY_HEARTBEAT_URL: url,
        OBSERVABILITY_SWITCHES_OFF: ALL_BUT(['job_queue']),
      }),
      fetch: async (input) => {
        heartbeats.push(String(input));
        return new Response(null, { status: 200 });
      },
    });
    world.queues.push({ name: 'a', ready: 1, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 20 * 60 });
    world.mailers.primary.failAlways('unavailable');
    let run = await evaluator.runOnce();
    expect(run).toMatchObject({ firing: ['switch:job_queue'], pagesSent: 0, pagesOwed: 1, heartbeat: 'skipped' });
    expect(heartbeats).toEqual([]);
    expect(lines.some((line) => line.msg === 'observability.page_failed')).toBe(true);

    world.mailers.primary.recover();
    clock.advance(MINUTE_MS);
    run = await evaluator.runOnce();
    expect(run).toMatchObject({ pagesSent: 1, pagesOwed: 0, heartbeat: 'sent' });
    expect(heartbeats).toEqual([url]);
    expect(JSON.stringify(lines)).not.toContain('token-part');
  });

  it('sends no page and no heartbeat while no page address is set and a page is owed', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    let beats = 0;
    const evaluator = createEvaluator({
      services: world.services,
      settings: settings({
        OBSERVABILITY_HEARTBEAT_URL: 'https://heartbeat.example.test/ping',
        OBSERVABILITY_SWITCHES_OFF: ALL_BUT(['job_queue']),
      }),
      fetch: async () => {
        beats += 1;
        return new Response(null, { status: 200 });
      },
    });
    expect((await evaluator.runOnce()).heartbeat).toBe('sent');
    world.queues.push({ name: 'a', ready: 1, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 20 * 60 });
    clock.advance(MINUTE_MS);
    const run = await evaluator.runOnce();
    expect(run).toMatchObject({ pagesOwed: 1, heartbeat: 'skipped' });
    expect(beats).toBe(1);
  });

  it('a switch taken off resolves its alert like a quiet one', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    world.queues.push({ name: 'a', ready: 1, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 20 * 60 });
    const on = createEvaluator({
      services: world.services,
      copyId: 'copy_a',
      settings: settings({ OBSERVABILITY_SWITCHES_OFF: ALL_BUT(['job_queue']) }),
    });
    expect((await on.runOnce()).firing).toEqual(['switch:job_queue']);
    await on.stop();
    const off = createEvaluator({
      services: world.services,
      copyId: 'copy_b',
      settings: settings({ OBSERVABILITY_SWITCHES_OFF: [...DEAD_MANS_SWITCH_NAMES] }),
    });
    clock.advance(MINUTE_MS);
    await off.runOnce();
    clock.advance(RESOLVE_AFTER_MS);
    await off.runOnce();
    expect((await readAlerts(database.db))[0]).toMatchObject({ key: 'switch:job_queue', firing: false });
  });
});
