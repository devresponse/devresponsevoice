// Knowledge document states against 7.7, upload kinds and statuses against 8, and the deletion record
// `GET /v1/deletions/{id}` returns (8 `deletions`; 7.7 "Deletion").

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  type DeletionRecord,
  DeletionRecordSchema,
  DeletionStatusSchema,
  DeletionSubjectSchema,
  DOC_ERROR_CODES,
  DOC_ERROR_RETRYABLE,
  DOC_FINAL_ERROR_CODES,
  DOC_PROGRESS_EVENT_MIN_INTERVAL_MS,
  DOC_RETRYABLE_ERROR_CODES,
  DOC_STAGES,
  DOC_STATUSES,
  DocCountsSchema,
  type DocError,
  DocErrorCodeSchema,
  DocErrorSchema,
  DocProgressSchema,
  DocStageSchema,
  DocStatusSchema,
  isRetryableDocError,
  UPLOAD_KINDS,
  UPLOAD_STATUSES,
  UploadKindSchema,
  UploadStatusSchema,
} from '../src/documents.ts';

// 7.7, as written ----------------------------------------------------------------------------------

/** 7.7 "Lifecycle": "Five statuses, four stages." */
const STATUSES_7_7 = ['queued', 'processing', 'ready', 'failed', 'deleting'];
const STAGES_7_7 = ['extracting', 'chunking', 'embedding', 'indexing'];

/** 7.7 "Errors", the "Final" row; `malware_detected` is reserved. */
const FINAL_7_7 = [
  'unsupported_file_type',
  'file_too_large',
  'empty_file',
  'encrypted_file',
  'corrupt_file',
  'parse_limit_exceeded',
  'no_extractable_text',
  'content_too_large',
  'malware_detected',
];

/** 7.7 "Errors", the "Retryable" row. */
const RETRYABLE_7_7 = [
  'ocr_failed',
  'embedding_unavailable',
  'search_index_sync_failed',
  'processing_timeout',
  'internal_error',
];

const sorted = (names: readonly string[]): string[] => [...names].sort();

describe('Knowledge document states (7.7)', () => {
  it('has the five statuses of 7.7, and no cancelled', () => {
    expect([...DOC_STATUSES]).toEqual(STATUSES_7_7);
    expect(DocStatusSchema.safeParse('cancelled').success).toBe(false);
  });

  it('has the four stages of 7.7, in the order a document moves through them', () => {
    expect([...DOC_STAGES]).toEqual(STAGES_7_7);
    expect(DocStageSchema.safeParse('ocr').success).toBe(false);
  });

  it('classes the error codes as 7.7 does: final, and retryable', () => {
    expect(sorted(DOC_FINAL_ERROR_CODES)).toEqual(sorted(FINAL_7_7));
    expect(sorted(DOC_RETRYABLE_ERROR_CODES)).toEqual(sorted(RETRYABLE_7_7));
    expect(sorted(DOC_ERROR_CODES)).toEqual(sorted([...FINAL_7_7, ...RETRYABLE_7_7]));
    for (const code of DOC_ERROR_CODES) {
      expect([code, isRetryableDocError(code)]).toEqual([code, RETRYABLE_7_7.includes(code)]);
      expect(DOC_ERROR_RETRYABLE[code]).toBe(isRetryableDocError(code));
    }
  });

  it('never retries a parse a limit killed, so a bomb cannot crash-loop the parser (7.7 "Limits")', () => {
    expect(isRetryableDocError('parse_limit_exceeded')).toBe(false);
  });

  it('refuses an error code 7.7 does not list', () => {
    expect(DocErrorCodeSchema.safeParse('virus_found').success).toBe(false);
  });

  it('keeps progress a whole percentage from 0 to 100, or null until the total is known (7.7 "Progress")', () => {
    for (const progress of [0, 1, 37, 100, null]) expect(DocProgressSchema.safeParse(progress).success).toBe(true);
    for (const progress of [-1, 101, 37.5, '37']) {
      expect([progress, DocProgressSchema.safeParse(progress).success]).toEqual([progress, false]);
    }
  });

  it('sends at most one progress event per document every 3 seconds (7.7 "Progress")', () => {
    expect(DOC_PROGRESS_EVENT_MIN_INTERVAL_MS).toBe(3000);
  });

  it('counts pages, OCR pages and chunks, each null until known (8 `kb_docs`)', () => {
    expect(DocCountsSchema.safeParse({ pages: null, ocr_pages: null, chunks: null }).success).toBe(true);
    expect(DocCountsSchema.safeParse({ pages: 24, ocr_pages: 3, chunks: 210 }).success).toBe(true);
    expect(DocCountsSchema.safeParse({ pages: -1, ocr_pages: 0, chunks: 0 }).success).toBe(false);
    expect(DocCountsSchema.safeParse({ pages: 1, ocr_pages: 0 }).success).toBe(false);
  });
});

describe('Knowledge document errors (7.7 "Errors")', () => {
  const ENCRYPTED: DocError = {
    code: 'encrypted_file',
    message: 'The PDF is password-protected. Upload an unlocked copy.',
    retryable: false,
    stage: 'extracting',
  };

  it('carries a code, a readable message, retryable and the stage it happened in', () => {
    expect(DocErrorSchema.parse(ENCRYPTED)).toEqual(ENCRYPTED);
    for (const key of Object.keys(ENCRYPTED)) {
      const { [key as keyof DocError]: _, ...missing } = ENCRYPTED;
      expect([key, DocErrorSchema.safeParse(missing).success]).toEqual([key, false]);
    }
  });

  it("says retryable exactly when the code is, so a client that doesn't know a code still knows whether to reprocess", () => {
    expect(DocErrorSchema.safeParse({ ...ENCRYPTED, retryable: true }).success).toBe(false);
    const timeout = {
      code: 'processing_timeout',
      message: 'Processing took too long.',
      retryable: true,
      stage: 'chunking',
    };
    expect(DocErrorSchema.safeParse(timeout).success).toBe(true);
    expect(DocErrorSchema.safeParse({ ...timeout, retryable: false }).success).toBe(false);
  });

  it('refuses a file name, an empty message, or a stage 7.7 does not have (7.7 "Thin payloads")', () => {
    expect(DocErrorSchema.safeParse({ ...ENCRYPTED, file_name: 'prices.pdf' }).success).toBe(false);
    expect(DocErrorSchema.safeParse({ ...ENCRYPTED, message: '' }).success).toBe(false);
    expect(DocErrorSchema.safeParse({ ...ENCRYPTED, stage: 'uploading' }).success).toBe(false);
  });
});

describe('Uploads (8 `uploads`; 10.9 "Signed uploads")', () => {
  it('has the two kinds of 8: knowledge documents and greetings', () => {
    expect([...UPLOAD_KINDS]).toEqual(['knowledge_document', 'greeting']);
    expect(UploadKindSchema.safeParse('kb_document').success).toBe(false);
  });

  it('has the four statuses of 8', () => {
    expect([...UPLOAD_STATUSES]).toEqual(['pending', 'ready', 'rejected', 'attached']);
    expect(UploadStatusSchema.safeParse('processing').success).toBe(false);
  });
});

describe('Deletion record (8 `deletions`; 7.7 "Deletion")', () => {
  const VERIFIED: DeletionRecord = {
    id: 'del_2',
    org_id: 'org_a',
    subject: 'knowledge_document',
    subject_id: 'doc_6',
    actor: 'usr_owner1',
    status: 'verified',
    requested_at: '2026-12-04T09:00:00Z',
    verified_at: '2026-12-04T09:06:00Z',
    stores: [
      {
        store: 'search_index',
        adapter: 'turbopuffer',
        counts: {},
        verified_at: '2026-12-04T09:02:00Z',
      },
      {
        store: 'database',
        adapter: 'postgres',
        counts: { kb_chunks: 210, kb_vectors: 210 },
        verified_at: '2026-12-04T09:04:00Z',
      },
      { store: 'object_storage', adapter: 'r2', counts: { objects: 3 }, verified_at: '2026-12-04T09:05:00Z' },
      { store: 'object_storage', adapter: 's3', counts: { objects: 0 }, verified_at: '2026-12-04T09:05:30Z' },
    ],
  };

  it("parses a verified record: each store's counts and verification time (7.7 step 5)", () => {
    expect(DeletionRecordSchema.parse(VERIFIED)).toEqual(VERIFIED);
  });

  it('has the subjects and statuses of 8', () => {
    expect(DeletionSubjectSchema.options).toEqual(['knowledge_document', 'org']);
    expect(DeletionStatusSchema.options).toEqual(['running', 'verified', 'failed']);
  });

  it('keeps IDs and numbers only: no title or file name (7.7 step 1)', () => {
    expect(DeletionRecordSchema.safeParse({ ...VERIFIED, title: 'Price list' }).success).toBe(false);
    const [first, ...rest] = VERIFIED.stores;
    const named = { ...VERIFIED, stores: [{ ...first, file_name: 'prices.pdf' }, ...rest] };
    expect(DeletionRecordSchema.safeParse(named).success).toBe(false);
  });

  it('counts items by snake_case name, in whole non-negative numbers', () => {
    const withCounts = (counts: Record<string, unknown>) => ({
      ...VERIFIED,
      stores: [{ store: 'database', adapter: 'postgres', counts, verified_at: '2026-12-04T09:04:00Z' }],
    });
    expect(DeletionRecordSchema.safeParse(withCounts({ kb_chunks: 0 })).success).toBe(true);
    expect(DeletionRecordSchema.safeParse(withCounts({ 'KB chunks': 1 })).success).toBe(false);
    expect(DeletionRecordSchema.safeParse(withCounts({ kb_chunks: -1 })).success).toBe(false);
    expect(DeletionRecordSchema.safeParse(withCounts({ kb_chunks: 1.5 })).success).toBe(false);
  });

  it('is verified only once every store it lists is verified (7.7 steps 2-5)', () => {
    const [first, ...rest] = VERIFIED.stores;
    const unverifiedStore = { ...VERIFIED, stores: [{ ...first, verified_at: null }, ...rest] };
    expect(DeletionRecordSchema.safeParse(unverifiedStore).success).toBe(false);
    expect(DeletionRecordSchema.safeParse({ ...VERIFIED, verified_at: null }).success).toBe(false);
    expect(DeletionRecordSchema.safeParse({ ...VERIFIED, stores: [] }).success).toBe(false);
  });

  it('has no verification time while running or after failing', () => {
    const running = {
      ...VERIFIED,
      status: 'running',
      verified_at: null,
      stores: [{ ...VERIFIED.stores[0], verified_at: null }],
    };
    expect(DeletionRecordSchema.safeParse(running).success).toBe(true);
    expect(DeletionRecordSchema.safeParse({ ...running, status: 'failed' }).success).toBe(true);
    expect(DeletionRecordSchema.safeParse({ ...running, verified_at: '2026-12-04T09:06:00Z' }).success).toBe(false);
  });

  it('names the organization\'s own ID when it purges an organization (7.7 "Organization purge")', () => {
    const purge = { ...VERIFIED, subject: 'org', subject_id: 'org_a' };
    expect(DeletionRecordSchema.safeParse(purge).success).toBe(true);
    expect(DeletionRecordSchema.safeParse({ ...purge, subject_id: 'org_b' }).success).toBe(false);
  });

  it('records the actor: a kit user, or `system` for a retention purge (6.4)', () => {
    expect(DeletionRecordSchema.safeParse({ ...VERIFIED, actor: 'system' }).success).toBe(true);
    expect(DeletionRecordSchema.safeParse({ ...VERIFIED, actor: '' }).success).toBe(false);
  });
});
