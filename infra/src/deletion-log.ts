// Reading the deletion log after a restore (design 7.7 "Restores"). The log's key layout and entry
// are contracts (`deletionLogKey`, `deletionLogEntry`, `loggedAtOfKey`, `DeletionLogEntrySchema` in
// documents.ts; contracts Q245): W1-KNOW and W1-API write one object per change of a `deletions`
// row, never overwriting one, and the bucket's lock (infra/r2/) refuses overwrites and deletes for
// BACKUP_RETENTION_DAYS. W1-INFRA provides the bucket, its retention and the replay (replay.ts).

import {
  DELETION_LOG_PREFIX,
  type DeletionLogEntry,
  DeletionLogEntrySchema,
  deletionLogKey,
  loggedAtOfKey,
} from '@devresponse/voice-contracts';

/**
 * How far before the restore point a replay starts reading (7.7 "Restores"). A new deletion's
 * `running` entry is logged before the transaction that inserts its row commits, so no accepted
 * deletion is lost to a restore (contracts Q245), and a deletion committed just after the restore
 * point can carry an entry logged just before it; the clocks of the writer, the database and R2
 * differ too. Replaying a deletion twice is harmless (replay.ts), so the replay reads from this much
 * earlier, and the margin is required, not only prudent.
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
