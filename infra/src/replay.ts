// The deletion replay (design 7.7 "Restores"): after a point-in-time restore, and before traffic
// resumes, every deletion logged after the restore point is applied again to the restored database.
//
// For each deletion logged after the restore point (its latest entry), the replay:
// 1. writes its `core.deletions` row back as `running`, with no stores verified yet (`stores` `{}`, the
//    column's empty object keyed `<store>:<adapter>`), whatever the restored row said, so the deletion
//    workflow runs it again and verifies every store afresh. Each step of that workflow can safely run
//    twice (7.7), so a deletion that had finished runs again harmlessly;
// 2. for a knowledge document, sets the document (`knowledge.docs`) to `deleting`, so searches skip it
//    from that commit (7.6) and the deletion job purges it. A document the restored database doesn't
//    hold (made after the restore point) has no rows; the reconciler removes its objects (runbook
//    step 7).
//
// The workflow itself is the knowledge module's (documents) and the core module's org API
// (organizations): the replay only puts the restored database back into the state "deletion requested"
// (infra/QUESTIONS.md Q2). Each table is written as the module that owns it (`inModule` in one platform
// transaction): core's deletions as core, the document as knowledge.

import type { DeletionLogEntry, DeletionRecord } from '@devresponse/voice-contracts';
import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

export interface ReplayReport {
  /** Deletions the log holds after the restore point, each counted once. */
  deletions: number;
  /** Rows the restored database didn't have at all. */
  inserted: string[];
  /** Rows it had, set back to `running`. */
  reset: string[];
  /** Knowledge documents set to `deleting`. */
  documentsMarked: string[];
  /** Knowledge documents the restored database doesn't hold. */
  documentsMissing: string[];
  /** False for a dry run: the transaction was rolled back. */
  applied: boolean;
}

/** The latest entry of each deletion, in the order the deletions were first logged. */
export function latestPerDeletion(entries: readonly DeletionLogEntry[]): DeletionRecord[] {
  const latest = new Map<string, DeletionRecord>();
  for (const entry of entries) {
    const known = latest.get(entry.record.id);
    if (known && (known.org_id !== entry.record.org_id || known.subject_id !== entry.record.subject_id)) {
      throw new Error(`the deletion log names ${entry.record.id} for two different subjects`);
    }
    latest.set(entry.record.id, entry.record);
  }
  return [...latest.values()];
}

class DryRun extends Error {}

/**
 * Replays the deletions in one transaction as the platform. With `apply: false` it reports what it
 * would do and rolls back. Throws, changing nothing, when a restored row disagrees with the log about
 * its organization or subject.
 */
export async function replayDeletions(
  db: Kysely<VoiceDatabase>,
  entries: readonly DeletionLogEntry[],
  options: { apply: boolean },
): Promise<ReplayReport> {
  const records = latestPerDeletion(entries);
  const report: ReplayReport = {
    deletions: records.length,
    inserted: [],
    reset: [],
    documentsMarked: [],
    documentsMissing: [],
    applied: options.apply,
  };
  try {
    await withPlatform(db, async (handle) => {
      for (const record of records) {
        const row = await inModule(handle, 'core', async (tx) => {
          const written = await sql<{ inserted: boolean; org_id: string; subject: string; subject_id: string }>`
            INSERT INTO core.deletions (id, org_id, subject, subject_id, actor, status, requested_at, verified_at, stores)
            VALUES (${record.id}, ${record.org_id}, ${record.subject}, ${record.subject_id}, ${record.actor},
                    'running', ${record.requested_at}::timestamptz, NULL, '{}'::jsonb)
            ON CONFLICT (id) DO UPDATE SET status = 'running', verified_at = NULL, stores = '{}'::jsonb
            RETURNING (xmax = 0) AS inserted, org_id, subject, subject_id`.execute(tx);
          return written.rows[0];
        });
        if (
          !row ||
          row.org_id !== record.org_id ||
          row.subject !== record.subject ||
          row.subject_id !== record.subject_id
        ) {
          throw new Error(`the restored deletion ${record.id} names another subject than the log`);
        }
        (row.inserted ? report.inserted : report.reset).push(record.id);
        if (record.subject !== 'knowledge_document') continue;
        const marked = await inModule(handle, 'knowledge', async (tx) => {
          const updated = await sql<{ id: string }>`
            UPDATE knowledge.docs SET status = 'deleting'
            WHERE org_id = ${record.org_id} AND id = ${record.subject_id}
            RETURNING id`.execute(tx);
          return updated.rows.length;
        });
        (marked > 0 ? report.documentsMarked : report.documentsMissing).push(record.subject_id);
      }
      if (!options.apply) throw new DryRun();
    });
  } catch (error) {
    if (!(error instanceof DryRun)) throw error;
  }
  return report;
}
