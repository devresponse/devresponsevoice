// The two dead man's switches W1-OPS reports itself (contracts DEAD_MANS_SWITCHES; docs/briefs
// QUESTIONS.md Q36), on the evaluator's timer, not as pg-boss jobs, so a stuck queue can't silence its
// own switch:
//
// - `job_queue`: the largest wait of a job ready to run, across queues (`jobs.metrics()`), in
//   milliseconds: 0 when nothing is ready. pg-boss's null, a queue its monitor hasn't counted yet,
//   is nothing measured, not 0: when no queue with ready jobs has been measured, nothing is reported.
// - `wal_archive`: the age of `pg_stat_archiver.last_archived_time` by the database's clock. A
//   database that never archived reports nothing; the switch then goes stale and pages, unless this
//   environment lists it in OBSERVABILITY_SWITCHES_OFF.

import { platformDb, reportDeadMansSwitch, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { QueueMetrics } from '@devresponse/voice-jobs';
import { type Kysely, sql } from 'kysely';

/** The job queue's age in milliseconds, or null when nothing has been measured yet (Q36). */
export function jobQueueAgeMs(queues: readonly QueueMetrics[]): number | null {
  let oldest: number | null = null;
  for (const queue of queues) {
    const age = queue.ready === 0 ? 0 : queue.oldestReadySeconds === null ? null : queue.oldestReadySeconds * 1_000;
    if (age !== null) oldest = Math.max(oldest ?? 0, age);
  }
  return oldest;
}

/** The age of the last archived WAL segment by the database's clock, or null when it never archived. */
export async function walArchiveAgeMs(db: Kysely<VoiceDatabase>): Promise<number | null> {
  const rows = await withPlatform(db, async (tx) => {
    const { rows: found } = await sql<{ age_ms: string | null }>`
      select floor(extract(epoch from clock_timestamp() - last_archived_time) * 1000)::bigint as age_ms
        from pg_stat_archiver`.execute(platformDb(tx));
    return found;
  });
  const age = rows[0]?.age_ms;
  return age === null || age === undefined ? null : Math.max(0, Number(age));
}

/** What the evaluator's own reports did on one run. */
export interface OwnSwitchReports {
  job_queue: 'reported' | 'unmeasured' | 'off' | 'failed';
  wal_archive: 'reported' | 'unmeasured' | 'off' | 'failed';
}

/** Reports `job_queue` and `wal_archive`, each unless switched off. Never throws. */
export async function reportOwnSwitches(input: {
  db: Kysely<VoiceDatabase>;
  metrics: () => Promise<QueueMetrics[]>;
  off: ReadonlySet<string>;
}): Promise<OwnSwitchReports> {
  const report = async (name: 'job_queue' | 'wal_archive', age: () => Promise<number | null>) => {
    if (input.off.has(name)) return 'off' as const;
    try {
      const ms = await age();
      if (ms === null) return 'unmeasured' as const;
      return (await reportDeadMansSwitch(input.db, name, ms)) ? ('reported' as const) : ('failed' as const);
    } catch {
      return 'failed' as const;
    }
  };
  return {
    job_queue: await report('job_queue', async () => jobQueueAgeMs(await input.metrics())),
    wal_archive: await report('wal_archive', () => walArchiveAgeMs(input.db)),
  };
}
