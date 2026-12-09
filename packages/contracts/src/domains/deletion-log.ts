// The deletion log (7.7 "Restores"; QUESTIONS.md Q245, Q254): every change of a `deletions` row,
// written IDs only to a bucket of its own outside the database, which infra's replay reads after a
// point-in-time restore (infra QUESTIONS.md Q1, Q2). That bucket is not the files bucket
// `adapterFor('storage')` gives, so writers reach it only through this service: W1-KNOW for a
// knowledge document's deletion, W1-API for an organization's purge, each with
// `domain(services, 'deletionLog')`. The integrator implements it in apps/server over the log's
// bucket and passes deletionLogContract. The key and the body are `deletionLogKey` and
// `deletionLogEntry` (documents.ts).

import type { DeletionRecord } from '../documents.ts';

/** What `append` wrote: the object's key, and the time logged in its key and its body. */
export interface DeletionLogAppended {
  key: string;
  loggedAt: Date;
}

/** The deletion log. Implemented by the integrator (apps/server). */
export interface DeletionLog {
  /**
   * Logs `record` as it stands now, as one new object: key `deletionLogKey(record, loggedAt)`, body
   * `deletionLogEntry(record, loggedAt)`, with `loggedAt` read from the service's clock. Resolves once
   * the bucket holds the entry. An entry is never overwritten or deleted: each call writes a new one,
   * logged later than the one the same service wrote before it, so two calls with the same record in
   * the same millisecond still make two entries.
   *
   * Call it for every change of a `deletions` row: the new deletion's `running` entry before the
   * transaction that inserts the row commits, so a failure fails the request or the step and nothing
   * commits; later entries after their transaction commits, retried with the job (Q245).
   *
   * Throws, writing nothing, for a record `DeletionRecordSchema` refuses or an ID the key can't hold:
   * the caller's mistake, not a `DomainError`. Throws `DomainError('unavailable')`, with the store's
   * failure as its `cause`, when the bucket didn't take the entry: a request answers 503, and a job
   * tries again. An entry the bucket may have taken before failing is harmless: replaying a deletion
   * twice changes nothing (7.7).
   */
  append(record: DeletionRecord): Promise<DeletionLogAppended>;
}
