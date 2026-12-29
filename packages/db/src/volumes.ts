// The database volume's newest report (design 13.4 "Detection"; contracts `DATABASE_VOLUME`;
// docs/briefs/QUESTIONS.md Q44; ops.report_volume in db/migrations).
//
// The Postgres image's backup loop reports what its volume holds, and the volume's size, by SQL
// every 10 minutes (infra/postgres/voice-volume-report.sql). W1-OPS reads the reports here and pages
// while the newest is at 80% of the size or more. `reportVolume` saves one from TypeScript, for tests
// and any other reporter; like a dead man's switch's, a report that can't be saved is no failure of
// the caller's (the report goes stale, and the digest says so).

import { type Kysely, sql } from 'kysely';
import type { AllTables } from './schema/index.ts';
import { inModule, withPlatform } from './transactions.ts';

/** One volume's newest report, as `readVolumeReports` gives it. */
export interface VolumeReport {
  /** The volume's name, such as `postgres` (contracts `DATABASE_VOLUME.volume`). */
  volume: string;
  /** What the volume holds, in bytes. */
  usedBytes: number;
  /** The volume's size in bytes, or null when the reporter didn't know it (`VOICE_VOLUME_BYTES` unset). */
  sizeBytes: number | null;
  reportedAt: Date;
  /** How long ago it reported, by the database's clock, the one reports are timed by. */
  sinceMs: number;
}

const VOLUME_NAME = /^[a-z][a-z0-9_]{0,62}$/;

function bytes(value: number, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`reportVolume: ${what} must be a finite number of bytes, not ${String(value)}`);
  }
  return Math.max(0, Math.round(value));
}

/**
 * Saves a report of `volume` in a platform transaction of its own: `usedBytes` in use, out of
 * `sizeBytes` (null, or 0, when unknown). A negative count is 0 and a fraction is rounded. Resolves
 * true once saved and false when it couldn't be. Throws a TypeError for a name the table refuses or a
 * count that isn't a finite number.
 */
export async function reportVolume(
  db: Kysely<unknown> | Kysely<AllTables>,
  volume: string,
  usedBytes: number,
  sizeBytes: number | null = null,
): Promise<boolean> {
  if (!VOLUME_NAME.test(volume)) throw new TypeError(`reportVolume: not a volume name: ${JSON.stringify(volume)}`);
  const used = bytes(usedBytes, 'the bytes in use');
  const size = sizeBytes === null ? null : bytes(sizeBytes, "the volume's size");
  try {
    await withPlatform(db, (tx) =>
      inModule(tx, 'ops', (trx) =>
        sql`select ops.report_volume(${volume}, ${used}::bigint, ${size}::bigint)`.execute(trx),
      ),
    );
    return true;
  } catch {
    return false;
  }
}

/** Every volume's newest report, by name (W1-OPS's evaluator and digest). */
export async function readVolumeReports(db: Kysely<unknown> | Kysely<AllTables>): Promise<VolumeReport[]> {
  return withPlatform(db, (tx) =>
    inModule(tx, 'ops', async (trx) => {
      const { rows } = await sql<{
        volume: string;
        used_bytes: string;
        size_bytes: string | null;
        reported_at: Date;
        since_ms: string;
      }>`
      select volume, used_bytes, size_bytes, reported_at,
             greatest(0, floor(extract(epoch from clock_timestamp() - reported_at) * 1000))::bigint as since_ms
        from ops.volume_reports
       order by volume`.execute(trx);
      return rows.map((row) => ({
        volume: row.volume,
        usedBytes: Number(row.used_bytes),
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        reportedAt: row.reported_at,
        sinceMs: Number(row.since_ms),
      }));
    }),
  );
}
