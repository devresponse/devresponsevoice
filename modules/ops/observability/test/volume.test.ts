// The database volume's page (docs/briefs/QUESTIONS.md Q44; contracts DATABASE_VOLUME) through the
// evaluator, with reports saved by packages/db's reportVolume, and the digest's line about it.

import { DATABASE_VOLUME, DEAD_MANS_SWITCH_NAMES } from '@devresponse/voice-contracts';
import { platformDb, reportVolume, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  collectDigest,
  createEvaluator,
  PAGE_RULES,
  pageSubject,
  RESOLVE_AFTER_MS,
  VOLUME_RUNBOOK,
} from '../src/index.ts';
import type { ObservabilityTables } from '../src/tables.ts';
import { fakeWorld, PAGE_TO, settings, testClock } from './helpers.ts';

const database = useTestDatabase();
const MINUTE_MS = 60_000;
const GB = 1_000_000_000;
const SIZE = 50 * GB;
const KEY = `volume:${DATABASE_VOLUME.volume}`;

beforeAll(async () => {
  await database.ready();
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    await sql`delete from volume_reports`.execute(q);
    await q.deleteFrom('observability_alerts').execute();
    await q.deleteFrom('observability_evaluator').execute();
  });
});

async function report(share: number, size: number | null = SIZE, volume: string = DATABASE_VOLUME.volume) {
  expect(await reportVolume(database.db, volume, Math.round(share * SIZE), size)).toBe(true);
}

async function reportedAgo(ms: number) {
  await withPlatform(database.db, (tx) =>
    sql`update volume_reports set reported_at = now() - ${`${ms} milliseconds`}::interval`.execute(platformDb(tx)),
  );
}

function evaluator(clock: ReturnType<typeof testClock>) {
  const world = fakeWorld(database.db, clock.now);
  const evaluator = createEvaluator({
    services: world.services,
    settings: settings({ OBSERVABILITY_PAGE_EMAILS: PAGE_TO, OBSERVABILITY_SWITCHES_OFF: [...DEAD_MANS_SWITCH_NAMES] }),
    rules: PAGE_RULES.filter((rule) => rule.name === 'database_volume'),
  });
  return { world, evaluator };
}

async function digestVolume(clock: ReturnType<typeof testClock>) {
  const world = fakeWorld(database.db, clock.now);
  return (await collectDigest({ services: world.services, settings: settings() })).volume;
}

describe('the database volume page', () => {
  it('stays quiet at 79% and pages at 80%, naming the runbook; resolves once a report is under it', async () => {
    const clock = testClock();
    const { world, evaluator: run } = evaluator(clock);
    await report(0.79);
    expect((await run.runOnce()).firing).toEqual([]);

    clock.advance(10 * MINUTE_MS);
    await report(0.8);
    expect((await run.runOnce()).firing).toEqual([KEY]);
    const [fired] = world.mails();
    expect(fired?.subject).toBe(pageSubject(KEY));
    expect(fired?.text).toContain('holds 40 GB of 50 GB (80%)');
    expect(fired?.text).toContain(VOLUME_RUNBOOK);

    clock.advance(10 * MINUTE_MS);
    await report(0.6);
    expect((await run.runOnce()).firing).toEqual([]);
    clock.advance(RESOLVE_AFTER_MS);
    expect((await run.runOnce()).pagesSent).toBe(1);
    expect(world.mails()[1]?.text).toMatch(/^RESOLVED at /);
    expect(await digestVolume(clock)).toBe('Database volume (postgres): at 60% of 50 GB (pages at 80%)');
  });

  it('does not page without a size, and the digest says to set VOICE_VOLUME_BYTES', async () => {
    const clock = testClock();
    const { evaluator: run } = evaluator(clock);
    await report(0.95, null);
    expect((await run.runOnce()).firing).toEqual([]);
    expect(await digestVolume(clock)).toBe(
      "Database volume (postgres): no size set (VOICE_VOLUME_BYTES), so it can't page; it holds 47.5 GB",
    );
  });

  it('does not page on a stale report, and the digest says how long it has been', async () => {
    const clock = testClock();
    const { evaluator: run } = evaluator(clock);
    await report(0.95);
    await reportedAgo(DATABASE_VOLUME.staleAfterMs + 15 * MINUTE_MS);
    expect((await run.runOnce()).firing).toEqual([]);
    expect(await digestVolume(clock)).toBe(
      "Database volume (postgres): no report for 75 minutes, so it can't page (the Postgres backup loop reports every 10 minutes)",
    );
  });

  it("ignores another volume's report, and the digest says none came", async () => {
    const clock = testClock();
    const { evaluator: run } = evaluator(clock);
    await report(0.99, SIZE, 'scratch');
    expect((await run.runOnce()).firing).toEqual([]);
    expect(await digestVolume(clock)).toBe(
      'Database volume (postgres): no report yet (the Postgres backup loop reports every 10 minutes)',
    );
  });
});
