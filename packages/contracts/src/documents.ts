// Knowledge documents (7.7): statuses, stages, error codes, and the shapes the API and events carry.
// Clients treat statuses, stages and error codes as open lists, so adding one later breaks nothing.
// Also the upload kinds and statuses (8 `uploads`; 10.9 "Signed uploads") and the deletion record
// `GET /v1/deletions/{id}` returns (8 `deletions`; 7.7 "Deletion"). JSON shapes are snake_case.

import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.ts';

/** 7.7 "Errors". `malware_detected` is reserved for when scanning joins (7.7 "File checks"). */
export const DOC_ERROR_CODES = [
  'unsupported_file_type',
  'file_too_large',
  'empty_file',
  'encrypted_file',
  'corrupt_file',
  'parse_limit_exceeded',
  'no_extractable_text',
  'content_too_large',
  'malware_detected',
  'ocr_failed',
  'embedding_unavailable',
  'search_index_sync_failed',
  'processing_timeout',
  'internal_error',
] as const;
export const DocErrorCodeSchema = z.enum(DOC_ERROR_CODES);
export type DocErrorCode = z.infer<typeof DocErrorCodeSchema>;

/**
 * Whether each code is retried (7.7 "Errors"). Final codes never are. Retryable ones are retried
 * automatically inside `processing`; once retries are used up the document fails, and
 * `POST /v1/knowledge/documents/{id}/reprocess` tries again.
 */
export const DOC_ERROR_RETRYABLE: Readonly<Record<DocErrorCode, boolean>> = {
  unsupported_file_type: false,
  file_too_large: false,
  empty_file: false,
  encrypted_file: false,
  corrupt_file: false,
  parse_limit_exceeded: false,
  no_extractable_text: false,
  content_too_large: false,
  malware_detected: false,
  ocr_failed: true,
  embedding_unavailable: true,
  search_index_sync_failed: true,
  processing_timeout: true,
  internal_error: true,
};

export function isRetryableDocError(code: DocErrorCode): boolean {
  return DOC_ERROR_RETRYABLE[code];
}

/** The "Final" row of 7.7 "Errors": never retried, and reprocessing can't help. */
export const DOC_FINAL_ERROR_CODES: readonly DocErrorCode[] = DOC_ERROR_CODES.filter(
  (code) => !DOC_ERROR_RETRYABLE[code],
);

/** The "Retryable" row of 7.7 "Errors": retried inside `processing`, then by `…/reprocess`. */
export const DOC_RETRYABLE_ERROR_CODES: readonly DocErrorCode[] = DOC_ERROR_CODES.filter(
  (code) => DOC_ERROR_RETRYABLE[code],
);

// Lifecycle -------------------------------------------------------------------------------------

/**
 * A knowledge document's status (7.7 "Lifecycle"; 8 `kb_docs.status`). Five statuses: there is no
 * `cancelled` (deleting a queued or processing document cancels it), retries stay inside
 * `processing`, a partial success is `ready` with warnings, and a document whose purge is verified is
 * gone (404), not a status. Clients treat this as an open list (7.7).
 */
export const DOC_STATUSES = ['queued', 'processing', 'ready', 'failed', 'deleting'] as const;
export const DocStatusSchema = z.enum(DOC_STATUSES);
export type DocStatus = z.infer<typeof DocStatusSchema>;

/**
 * The stages a `processing` document moves through, in this order (7.7 "Lifecycle"; 8 `kb_docs.stage`).
 * Clients treat this as an open list (7.7).
 */
export const DOC_STAGES = ['extracting', 'chunking', 'embedding', 'indexing'] as const;
export const DocStageSchema = z.enum(DOC_STAGES);
export type DocStage = z.infer<typeof DocStageSchema>;

/**
 * Progress through the current stage as a whole percentage, 0 to 100, where something can be
 * counted: pages during OCR, chunks during embedding. Null until the total is known, and outside
 * `processing` (7.7 "Progress").
 */
export const DocProgressSchema = z.number().int().min(0).max(100).nullable();
export type DocProgress = z.infer<typeof DocProgressSchema>;

/**
 * 7.7 "Progress", 10.9: at most one `knowledge_document.progress` event per document every 3
 * seconds, never one per page. The limit holds back percentage updates; a stage change always sends
 * its event (16 "Document lifecycle": every status and stage change emits its event).
 */
export const DOC_PROGRESS_EVENT_MIN_INTERVAL_MS = 3000;

/**
 * Why a document's processing failed (7.7 "Errors"; 8 `kb_docs.error`). Carried by a `failed`
 * document, and as the last error while automatic retries run inside `processing` (7.7).
 */
export const DocErrorSchema = z
  .strictObject({
    /** Stable: clients key on it, and treat the list as open (7.7). */
    code: DocErrorCodeSchema,
    /** Readable, in words an admin can act on. Never the file name or extracted text (7.7 "Thin payloads"). */
    message: z.string().min(1).max(500),
    /**
     * Always `isRetryableDocError(code)`, so a client that doesn't know a newer code can still tell
     * whether `…/reprocess` may help (7.7).
     */
    retryable: z.boolean(),
    /** The stage it happened in (7.7 "Errors"). */
    stage: DocStageSchema,
  })
  .superRefine((error, ctx) => {
    if (error.retryable !== isRetryableDocError(error.code)) {
      ctx.addIssue({
        code: 'custom',
        path: ['retryable'],
        message: `${error.code} is ${isRetryableDocError(error.code) ? 'retryable' : 'final'} (7.7 "Errors")`,
      });
    }
  });
export type DocError = z.infer<typeof DocErrorSchema>;

/** A document's counts (8 `kb_docs`: page, OCR page and chunk counts). Each is null until known. */
export const DocCountsSchema = z.strictObject({
  /** Pages in the file; null until extraction counts them. */
  pages: z.number().int().nonnegative().nullable(),
  /** Pages without a usable text layer, read by OCR (7.7 "Scanned PDF pages"). */
  ocr_pages: z.number().int().nonnegative().nullable(),
  /** Chunks saved for search (7.6). */
  chunks: z.number().int().nonnegative().nullable(),
});
export type DocCounts = z.infer<typeof DocCountsSchema>;

// Uploads -----------------------------------------------------------------------------------------

/**
 * What an upload is for (8 `uploads.kind`; 10.9 "Signed uploads" step 1). The kind keeps the full
 * word "knowledge"; only database tables use `kb_` (8).
 */
export const UPLOAD_KINDS = ['knowledge_document', 'greeting'] as const;
export const UploadKindSchema = z.enum(UPLOAD_KINDS);
export type UploadKind = z.infer<typeof UploadKindSchema>;

/**
 * An upload's status (8 `uploads.status`; 10.9 "Signed uploads"):
 * - `pending`: the signed PUT URL is issued and the file may not have arrived (steps 1-3)
 * - `ready`: `/complete` checked the real size and first bytes and copied the file to its final key (step 4)
 * - `rejected`: `/complete` refused it: empty, too large, or bytes that don't match the declared type (step 4)
 * - `attached`: a document or an agent took it by `upload_id` (step 5)
 *
 * Uploads never finished or never attached are deleted after 24 hours (10.9).
 */
export const UPLOAD_STATUSES = ['pending', 'ready', 'rejected', 'attached'] as const;
export const UploadStatusSchema = z.enum(UPLOAD_STATUSES);
export type UploadStatus = z.infer<typeof UploadStatusSchema>;

// Deletions -----------------------------------------------------------------------------------------

/**
 * What a deletion removes (8 `deletions.subject`): one knowledge document (7.7 "Deletion"), or a whole
 * organization when its retention period ends (7.7 "Organization purge", 6.4).
 */
export const DeletionSubjectSchema = z.enum(['knowledge_document', 'org']);
export type DeletionSubject = z.infer<typeof DeletionSubjectSchema>;

/**
 * 8 `deletions.status`: `running` until every store is checked; `verified` once each store is
 * confirmed empty (7.7 steps 2-5); `failed` when a store could not be verified. Every step can safely
 * run twice, so a crash resumes the purge (7.7).
 */
export const DeletionStatusSchema = z.enum(['running', 'verified', 'failed']);
export type DeletionStatus = z.infer<typeof DeletionStatusSchema>;

/**
 * The kinds of store a deletion clears (7.7 "Where a document lives"): the external search index when
 * one is live (step 2), Voice's database (step 3), and object storage, where every storage adapter is
 * listed because reads try both (step 4).
 */
export const DeletionStoreSchema = z.enum(['search_index', 'database', 'object_storage']);
export type DeletionStore = z.infer<typeof DeletionStoreSchema>;

/** One store's evidence in a deletion record (7.7 step 5: "each store's counts and times"). IDs and numbers only. */
export const DeletionStoreRecordSchema = z.strictObject({
  store: DeletionStoreSchema,
  /**
   * The adapter that holds the data (7.2): `postgres` for the database, a storage adapter such as `r2`
   * or `s3`, the external index's adapter.
   */
  adapter: z.string().min(1).max(64),
  /**
   * What was deleted, by item, in snake_case: rows per table (`kb_chunks`, `kb_vectors`), `objects`,
   * `index_entries`, `index_spaces`. Database rows deleted are compared with a count taken first,
   * because a delete that row-level security filters away reports zero rows (7.7 step 3). An adapter
   * that can't count what it deleted reports nothing here and is verified by a count of zero (step 2).
   */
  counts: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/, 'a snake_case item name'), z.number().int().nonnegative()),
  /**
   * When the store was confirmed empty: a count of zero with a consistent read in the index (step 2),
   * no rows left (step 3), a 404 for the prefix in storage (step 4). Null until then.
   */
  verified_at: TimestampSchema.nullable(),
});
export type DeletionStoreRecord = z.infer<typeof DeletionStoreRecordSchema>;

/**
 * A deletion's evidence: the `deletions` row (8) as `GET /v1/deletions/{id}` returns it (10.4), also
 * written, IDs only, to the deletion log outside the database that is replayed after a restore (7.7
 * "Restores"). Never a title or a file name (7.7 step 1).
 */
export const DeletionRecordSchema = z
  .strictObject({
    /** The `deletion_id` that `DELETE /v1/knowledge/documents/{id}` returns with its 202 (7.7 step 1). */
    id: IdSchema,
    org_id: IdSchema,
    subject: DeletionSubjectSchema,
    /** The document's ID, or the organization's own ID for an organization purge. */
    subject_id: IdSchema,
    /** The kit user who asked (kit IDs are kept unchanged, 6.4), or `system` for a retention purge (6.4, 12). */
    actor: IdSchema,
    status: DeletionStatusSchema,
    requested_at: TimestampSchema,
    /** When every store was verified; null unless `verified`. */
    verified_at: TimestampSchema.nullable(),
    /** Each store and its counts and verification time (7.7 step 5). */
    stores: z.array(DeletionStoreRecordSchema),
  })
  .superRefine((record, ctx) => {
    if (record.subject === 'org' && record.subject_id !== record.org_id) {
      ctx.addIssue({
        code: 'custom',
        path: ['subject_id'],
        message: "an organization purge names the organization's own ID",
      });
    }
    if (record.status !== 'verified') {
      if (record.verified_at !== null) {
        ctx.addIssue({ code: 'custom', path: ['verified_at'], message: 'only a verified deletion has verified_at' });
      }
      return;
    }
    if (record.verified_at === null) {
      ctx.addIssue({ code: 'custom', path: ['verified_at'], message: 'a verified deletion has verified_at' });
    }
    if (record.stores.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['stores'], message: 'a verified deletion lists the stores it checked' });
    }
    record.stores.forEach((store, i) => {
      if (store.verified_at === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['stores', i, 'verified_at'],
          message: 'every store of a verified deletion is verified',
        });
      }
    });
  });
export type DeletionRecord = z.infer<typeof DeletionRecordSchema>;

// The deletion log (7.7 "Restores"; QUESTIONS.md Q245) --------------------------------------------
//
// Every change of a `deletions` row is also written, IDs only, as one object in a bucket of its own,
// outside the database, which a point-in-time restore can't rewind. After a restore, infra's replay
// reads the entries logged after the restore point and puts each deletion back to `running`.
//
// Key: `deletions/{YYYY}/{MM}/{DD}/{logged_at}.{deletion id}.{status}.json`, with `logged_at` in UTC to
// the millisecond, so a listing sorts by when each entry was logged and a replay can start at the
// restore point's day. Body: `{ logged_at, record }`. An entry is never overwritten or deleted: the
// bucket's lock refuses both for `DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS`.

/** The prefix of every object in the deletion log. */
export const DELETION_LOG_PREFIX = 'deletions/';

/** One object of the deletion log: the record as it stood when it was logged. */
export const DeletionLogEntrySchema = z.strictObject({
  /** When the writer logged this entry, in UTC; the replay compares it with the restore point. */
  logged_at: z.iso.datetime({ offset: false }),
  record: DeletionRecordSchema,
});
export type DeletionLogEntry = z.infer<typeof DeletionLogEntrySchema>;

const DELETION_LOG_ID = /^[A-Za-z0-9_-]+$/;
const DELETION_LOG_KEY =
  /^deletions\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{8}T\d{9}Z)\.([A-Za-z0-9_-]+)\.(running|verified|failed)\.json$/;

/** Where the entry for `record`, logged at `loggedAt`, is written. Throws for an ID that could break the layout. */
export function deletionLogKey(record: Pick<DeletionRecord, 'id' | 'status'>, loggedAt: Date): string {
  if (!DELETION_LOG_ID.test(record.id)) {
    throw new Error(`a deletion ID in the log holds letters, digits, _ and - only: ${JSON.stringify(record.id)}`);
  }
  const iso = loggedAt.toISOString();
  const compact = iso.replace(/[-:.]/g, '');
  return `${DELETION_LOG_PREFIX}${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/${compact}.${record.id}.${record.status}.json`;
}

/**
 * The body written at that key. The record is checked against DeletionRecordSchema, so a record
 * carrying a title or a file name (7.7 step 1) can't be logged.
 */
export function deletionLogEntry(record: DeletionRecord, loggedAt: Date): string {
  return JSON.stringify(DeletionLogEntrySchema.parse({ logged_at: loggedAt.toISOString(), record }));
}

/** When the entry at `key` was logged, or null for a key that isn't the log's. */
export function loggedAtOfKey(key: string): Date | null {
  const stamp = DELETION_LOG_KEY.exec(key)?.[4];
  if (stamp === undefined) return null;
  const at = new Date(
    `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`,
  );
  return Number.isNaN(at.getTime()) ? null : at;
}
