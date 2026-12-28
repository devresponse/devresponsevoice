// Reporting a dead man's switch (design 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`;
// ops.report_switch in db/migrations).
//
// The owner of each switch reports it after the work it watches: a beat (age 0), or the age of the
// oldest thing waiting. The ops module pages when the newest report is too old or its age too high, so
// a report that can't be saved needs no handling of its own: the switch goes stale and pages, which is
// what a database the owner can't reach should do. Reporting therefore never fails the work.

import { DEAD_MANS_SWITCHES, type DeadMansSwitchName } from '@devresponse/voice-contracts';
import { type Kysely, sql } from 'kysely';
import type { AllTables } from './schema/index.ts';
import { inModule, withPlatform } from './transactions.ts';

/** One switch's newest report, as `readDeadMansSwitches` gives it. */
export interface DeadMansSwitchReport {
  name: string;
  /** The age it reported: 0 for a beat. */
  ageMs: number;
  reportedAt: Date;
  /** How long ago it reported, by the database's clock, the one reports are timed by. */
  sinceMs: number;
}

/**
 * Saves a report of `name`, in a platform transaction of its own as the ops module, so it stays
 * whatever becomes of the caller's: `ageMs` is the age of the oldest thing waiting, in milliseconds,
 * or 0 for a beat. A negative age counts as 0; a fraction is rounded. Resolves true once saved and
 * false when it couldn't be (the switch then goes stale and pages). Throws a TypeError for a name the
 * contracts don't list or an age that isn't a finite number.
 */
export async function reportDeadMansSwitch(
  db: Kysely<unknown> | Kysely<AllTables>,
  name: DeadMansSwitchName,
  ageMs = 0,
): Promise<boolean> {
  if (!Object.hasOwn(DEAD_MANS_SWITCHES, name)) {
    throw new TypeError(`reportDeadMansSwitch: not a dead man's switch: ${JSON.stringify(name)}`);
  }
  if (typeof ageMs !== 'number' || !Number.isFinite(ageMs)) {
    throw new TypeError(`reportDeadMansSwitch: the age must be a finite number of milliseconds, not ${String(ageMs)}`);
  }
  const age = Math.max(0, Math.round(ageMs));
  try {
    await withPlatform(db, (tx) =>
      inModule(tx, 'ops', (trx) => sql`select ops.report_switch(${name}, ${age}::bigint)`.execute(trx)),
    );
    return true;
  } catch {
    return false;
  }
}

/** Every switch's newest report, by name (the ops evaluator; `/v1/ops/health`). */
export async function readDeadMansSwitches(db: Kysely<unknown> | Kysely<AllTables>): Promise<DeadMansSwitchReport[]> {
  return withPlatform(db, (tx) =>
    inModule(tx, 'ops', async (trx) => {
      const { rows } = await sql<{ name: string; age_ms: string; reported_at: Date; since_ms: string }>`
        select name, age_ms, reported_at,
               greatest(0, floor(extract(epoch from clock_timestamp() - reported_at) * 1000))::bigint as since_ms
          from ops.dead_mans_switches
         order by name`.execute(trx);
      return rows.map((row) => ({
        name: row.name,
        ageMs: Number(row.age_ms),
        reportedAt: row.reported_at,
        sinceMs: Number(row.since_ms),
      }));
    }),
  );
}
