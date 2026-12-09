// The deletion log (design 7.7 "Restores"): every deletion record is also written, IDs only, as an
// append-only object in a bucket of its own, outside the database, so that a point-in-time restore,
// which rewinds the `deletions` table too, can replay the deletions logged after its restore point.
//
// W1-INFRA provides the bucket (infra/r2/), its retention and the replay (replay.ts). The writers are
// W1-KNOW and W1-API, whenever they insert or update a `deletions` row: they write one object per
// change with `deletionLogKey` and `deletionLogEntry`, and never overwrite or delete one. The bucket's
// lock refuses both for BACKUP_RETENTION_DAYS, so the log stays append-only (infra/QUESTIONS.md Q1).
//
// Key layout: `deletions/{YYYY}/{MM}/{DD}/{logged_at}.{deletion id}.{status}.json`, with `logged_at`
// in UTC to the millisecond, so a listing sorts by the time each entry was logged and a replay can
// start at the restore point's day.

import { type DeletionRecord, DeletionRecordSchema } from '@devresponse/voice-contracts';
import { z } from 'zod';

export const DELETION_LOG_PREFIX = 'deletions/';

/** One object of the log: the record as it stood when it was logged. */
export const DeletionLogEntrySchema = z.strictObject({
  /** When the writer logged this entry; the replay compares it with the restore point. */
  logged_at: z.iso.datetime({ offset: false }),
  record: DeletionRecordSchema,
});
export type DeletionLogEntry = z.infer<typeof DeletionLogEntrySchema>;

const KEY = /^deletions\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{8}T\d{9}Z)\.([A-Za-z0-9_-]+)\.(running|verified|failed)\.json$/;

function compact(at: Date): string {
  return at.toISOString().replace(/[-:.]/g, '');
}

/** Where the entry for `record`, logged at `loggedAt`, is written. */
export function deletionLogKey(record: Pick<DeletionRecord, 'id' | 'status'>, loggedAt: Date): string {
  if (!/^[A-Za-z0-9_-]+$/.test(record.id)) {
    throw new Error(`a deletion ID for the log holds letters, digits, _ and - only: ${record.id}`);
  }
  const iso = loggedAt.toISOString();
  return `${DELETION_LOG_PREFIX}${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${compact(loggedAt)}.${record.id}.${record.status}.json`;
}

/** The body written at that key: validated, so a record with a title or a file name can't be logged. */
export function deletionLogEntry(record: DeletionRecord, loggedAt: Date): string {
  return JSON.stringify(DeletionLogEntrySchema.parse({ logged_at: loggedAt.toISOString(), record }));
}

/** When the entry at `key` was logged, or null for a key that isn't the log's. */
export function loggedAtOfKey(key: string): Date | null {
  const match = KEY.exec(key);
  if (!match?.[4]) return null;
  const c = match[4];
  const at = new Date(
    `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}T${c.slice(9, 11)}:${c.slice(11, 13)}:${c.slice(13, 15)}.${c.slice(15, 18)}Z`,
  );
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * How far before the restore point a replay starts reading (7.7 "Restores"). An entry is logged after
 * its row commits, so the two can fall on either side of the restore point, and the clocks of the
 * writer, the database and R2 differ. Replaying a deletion twice is harmless (replay.ts), so the
 * replay reads from this much earlier.
 */
export const REPLAY_MARGIN_MS = 10 * 60_000;

/** Where a replay for a restore to `restorePoint` starts reading the log. */
export function replayFrom(restorePoint: Date): Date {
  return new Date(restorePoint.getTime() - REPLAY_MARGIN_MS);
}

/** What the replay reads the log through: the contracts' `BlobStore`, or a local copy (dir-store.ts). */
export interface DeletionLogSource {
  list(prefix: string): AsyncIterable<{ key: string }>;
  get(key: string): Promise<ReadableStream<Uint8Array> | null>;
}

/** The days, as key prefixes, from the restore point's day to `until`'s day, both included. */
export function dayPrefixes(after: Date, until: Date): string[] {
  const out: string[] = [];
  const day = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate()));
  while (day.getTime() <= until.getTime()) {
    const iso = day.toISOString();
    out.push(`${DELETION_LOG_PREFIX}${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/`);
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return out;
}

/**
 * Every entry logged strictly after `after`, oldest first. A key that isn't the log's is an error,
 * not skipped: a log that can't be read whole must stop the restore (7.7).
 */
export async function readDeletionLog(
  source: DeletionLogSource,
  after: Date,
  until: Date = new Date(),
): Promise<DeletionLogEntry[]> {
  const found: { key: string; at: Date }[] = [];
  for (const prefix of dayPrefixes(after, until)) {
    for await (const { key } of source.list(prefix)) {
      const at = loggedAtOfKey(key);
      if (at === null) throw new Error(`the deletion log holds an object it doesn't know: ${key}`);
      if (at.getTime() > after.getTime()) found.push({ key, at });
    }
  }
  found.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : 1));
  const entries: DeletionLogEntry[] = [];
  for (const { key, at } of found) {
    const body = await source.get(key);
    if (body === null) throw new Error(`the deletion log lost ${key} while it was read`);
    const entry = DeletionLogEntrySchema.parse(JSON.parse(await new Response(body).text()));
    if (new Date(entry.logged_at).getTime() !== at.getTime() || deletionLogKey(entry.record, at) !== key) {
      throw new Error(`the deletion log entry at ${key} doesn't match its key`);
    }
    entries.push(entry);
  }
  return entries;
}
