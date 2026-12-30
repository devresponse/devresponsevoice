// Processing a knowledge document (7.7 "Lifecycle", "Text extraction", "Parser service"; 7.6): the
// first pass extracts the text through the parser, pages it flags as scanned go to the OCR queue,
// and then the text is chunked, embedded and saved for search, and the document becomes ready.
//
// - The worker re-reads the document's status, locked, before each stage and in the transaction that
//   saves its chunks, so a deletion accepted meanwhile cancels the work (7.7 "Five statuses").
// - Every change of the row and its event share a transaction, the row first (7.7 "Order"). A stage
//   change always sends `knowledge_document.progress`; a percentage alone at most once every
//   DOC_PROGRESS_EVENT_MIN_INTERVAL_MS.
// - A failure is a DocFailure with its 7.7 code. A final one fails the document at once; a retryable
//   one is recorded as the last error and thrown, so the job retries it, and on the job's last attempt
//   it fails the document, which `…/reprocess` may then queue again.
// - A failing embedder doesn't hold a document back: its chunks are saved by keyword only, it becomes
//   ready with a warning, and the organization's re-embed adds the vectors once the embedder answers
//   (QUESTIONS.md Q43). Only while an external index is the active one is it a retryable failure.
// - The parser's kills are counted on the row (`parse_kills`): at PARSER_LIMITS.KILLS_BEFORE_FAILURE
//   the document fails as `parse_limit_exceeded` and is never tried again (document-extractor.ts).

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  DOC_PROGRESS_EVENT_MIN_INTERVAL_MS,
  type DocErrorCode,
  type DocStage,
  type DocumentExtractor,
  type DocumentLang,
  type Extraction,
  ExtractionSchema,
  isRetryableDocError,
  type OrgTransaction,
  PARSER_LIMITS,
  type ParseLimits,
  UPLOAD_LIMITS,
  uploadFinalKey,
  VendorError,
} from '@devresponse/voice-contracts';
import { type Logger, newId } from '@devresponse/voice-core';
import { type Chunk, chunkPages, normalizeText } from './chunking.ts';
import { kdb, withKnowledge } from './db.ts';
import { type DocRow, emitDocument, requireDocument, updateDocument } from './documents.ts';
import { type ExtractionFile, loadExtraction, readFromStores, saveExtraction } from './extraction-file.ts';
import { liveGenerations } from './generations.ts';
import { queueRemoval, queueSync, queueUpserts, waitsForExternalIndex } from './outbox.ts';
import { isVector, vectorText } from './vectors.ts';

/**
 * The parser's limits (7.7 "Limits, to tune on real files"). The design and the contracts give the
 * time, memory and image limits; the page, character and per-page OCR numbers are this package's
 * reading (QUESTIONS.md Q11).
 */
export const DOCUMENT_PARSE_LIMITS: ParseLimits = {
  timeoutMs: PARSER_LIMITS.DOCUMENT_TIMEOUT_MS,
  ocrPageTimeoutMs: 30_000,
  memoryMb: Math.floor(PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES / 1_000_000),
  maxPages: 1_000,
  maxChars: 2_000_000,
  maxImagePixels: PARSER_LIMITS.MAX_IMAGE_PIXELS,
};

/** "Caps on characters and chunks per document" (7.7): past it, `content_too_large` (Q11). */
export const MAX_CHUNKS_PER_DOCUMENT = 5_000;

/** Texts per `embed` call: the adapter splits further; this sets how often progress can move. */
export const EMBED_BATCH = 64;

/** The languages every document is read in: Voice serves English and French (7.7 "Scanned PDF pages"). */
const LANGS: DocumentLang[] = ['en', 'fr'];

const MESSAGES: Record<DocErrorCode, string> = {
  unsupported_file_type: 'This file type cannot be read. Upload a PDF, DOCX, TXT or MD file.',
  file_too_large: 'The file is larger than 25 MB. Split it and upload the parts.',
  empty_file: 'The file is empty.',
  encrypted_file: 'The file is password-protected. Upload an unlocked copy.',
  corrupt_file: 'The file is damaged or not what its type says. Save it again and upload the new copy.',
  parse_limit_exceeded: 'The file is too large or too complex to read safely. Split it into smaller files.',
  no_extractable_text: 'No text could be found in the file.',
  content_too_large: 'The file holds more text than one document may. Split it into smaller files.',
  malware_detected: 'The file was refused by the malware check.',
  ocr_failed: 'Reading the scanned pages failed.',
  embedding_unavailable: 'The search service could not process the text.',
  search_index_sync_failed: 'The document could not be added to search.',
  processing_timeout: 'Reading the file took too long.',
  internal_error: 'Something went wrong while processing the file.',
};

/** What a retryable failure's message adds: while the job retries it, and once its retries are used up. */
const RETRYING = ' It will be tried again.';
const RETRIES_USED_UP = ' Try again, or upload the file again.';

/** On a document whose chunks lack some vectors (QUESTIONS.md Q43). The re-embed takes it off. */
export const KEYWORD_ONLY_WARNING =
  'The agent finds this document by its words only for now. Search by meaning is added once the search service answers.';

/** A processing failure with its 7.7 code and the stage it happened in. */
export class DocFailure extends Error {
  override readonly name = 'DocFailure';
  readonly code: DocErrorCode;
  readonly stage: DocStage;

  constructor(code: DocErrorCode, stage: DocStage, options?: { cause?: unknown }) {
    super(MESSAGES[code], options);
    this.code = code;
    this.stage = stage;
  }

  get retryable(): boolean {
    return isRetryableDocError(this.code);
  }
}

/** What one job attempt needs beyond the services. */
export interface Attempt {
  /** The attempt is the job's last: a retryable failure fails the document instead of retrying. */
  last: boolean;
  signal: AbortSignal;
  logger: Logger;
  /** Queues the document's OCR pass in the caller's transaction (jobs.ts). */
  queueOcr(tx: OrgTransaction): Promise<void>;
  /**
   * Queues the organization's re-embed in the caller's transaction (jobs.ts), when the chunks went into
   * a generation by keyword only: one of another embedder's, which a re-embed is replacing or will
   * replace (src/reembed.ts; QUESTIONS.md Q34).
   */
  queueFill(tx: OrgTransaction): Promise<void>;
}

/**
 * How a pass ended. `indexing`: the chunks are saved and the document waits for the active external
 * index to confirm them, which the outbox's sync does (src/outbox.ts; QUESTIONS.md Q16).
 */
export type ProcessOutcome = 'ready' | 'indexing' | 'failed' | 'ocr_queued' | 'stale';

/** The job's data: IDs only. */
export interface DocumentRef {
  orgId: string;
  documentId: string;
}

// The stages ---------------------------------------------------------------------------------------

/**
 * Locks the document and checks it is still being worked on: null when it was deleted, finished or
 * reset meanwhile, and the work stops there without error.
 */
async function claim(tx: OrgTransaction, id: string, statuses: DocRow['status'][]): Promise<DocRow | null> {
  const row = await requireDocument(tx, id, true).catch(() => null);
  return row !== null && statuses.includes(row.status) ? row : null;
}

class Stopped extends Error {}

/** Moves a processing document to `stage`, with its event. Throws Stopped when it isn't processing any more. */
async function enterStage(
  s: Services,
  ref: DocumentRef,
  stage: DocStage,
  progress: number | null,
  extra: Parameters<typeof updateDocument>[2] = {},
): Promise<DocRow> {
  return withKnowledge(s.db, ref.orgId, async (tx) => {
    const row = await claim(tx, ref.documentId, ['processing']);
    if (row === null) throw new Stopped();
    const updated = await updateDocument(tx, ref.documentId, {
      ...extra,
      stage,
      progress,
      progress_event_at: s.now(),
    });
    await emitDocument(domain(s, 'events'), tx, 'knowledge_document.progress', updated);
    return updated;
  });
}

/** Records a percentage, and sends its event unless one went out for this document in the last 3 seconds. */
async function reportProgress(s: Services, ref: DocumentRef, progress: number): Promise<void> {
  await withKnowledge(s.db, ref.orgId, async (tx) => {
    const row = await claim(tx, ref.documentId, ['processing']);
    if (row === null) throw new Stopped();
    const now = s.now();
    const last = row.progress_event_at === null ? null : new Date(row.progress_event_at).getTime();
    const due = last === null || now.getTime() - last >= DOC_PROGRESS_EVENT_MIN_INTERVAL_MS;
    const updated = await updateDocument(tx, ref.documentId, due ? { progress, progress_event_at: now } : { progress });
    if (due && updated.progress !== row.progress) {
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.progress', updated);
    }
  });
}

function percent(done: number, total: number): number {
  return total <= 0 ? 0 : Math.min(100, Math.floor((done * 100) / total));
}

function checkSignal(signal: AbortSignal, stage: DocStage): void {
  if (signal.aborted) throw new DocFailure('processing_timeout', stage, { cause: signal.reason });
}

/** The original file, from whichever store holds it, capped at the upload limit. */
async function original(s: Services, row: DocRow): Promise<Uint8Array> {
  const bytes = await readFromStores(
    s,
    uploadFinalKey(row.org_id, row.upload_id),
    UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES,
  ).catch((error: unknown) => {
    throw new DocFailure('internal_error', 'extracting', { cause: error });
  });
  if (bytes === null)
    throw new DocFailure('internal_error', 'extracting', { cause: new Error('no store holds the file') });
  return bytes;
}

/** Counts a kill of the parser on this document; at the limit the document can't be read safely (7.7). */
async function countKill(s: Services, ref: DocumentRef): Promise<number> {
  return withKnowledge(s.db, ref.orgId, async (tx) => {
    const row = await claim(tx, ref.documentId, ['processing']);
    if (row === null) throw new Stopped();
    return (await updateDocument(tx, ref.documentId, { parse_kills: row.parse_kills + 1 })).parse_kills;
  });
}

/**
 * Runs one parser call, checking what comes back (Q16), and counting kills. A kill under the limit
 * tries again at once; the limit fails the document. A parser that can't be reached is retryable.
 */
async function runParser(
  s: Services,
  ref: DocumentRef,
  attempt: Attempt,
  stage: DocStage,
  failedCode: DocErrorCode,
  work: (extractor: DocumentExtractor) => Promise<Extraction>,
): Promise<Extract<Extraction, { ok: true }>> {
  const row = await withKnowledge(s.db, ref.orgId, (tx) => requireDocument(tx, ref.documentId));
  if (row.parse_kills >= PARSER_LIMITS.KILLS_BEFORE_FAILURE) throw new DocFailure('parse_limit_exceeded', stage);
  for (;;) {
    checkSignal(attempt.signal, stage);
    let answer: unknown;
    try {
      answer = await domain(s, 'failover').withFailover('document.extraction', work);
    } catch (error) {
      throw new DocFailure(failedCode, stage, { cause: error });
    }
    const checked = ExtractionSchema.safeParse(answer);
    if (!checked.success) {
      attempt.logger.error('the parser answered something the contract refuses', { document: ref.documentId });
      throw new DocFailure('internal_error', stage, { cause: checked.error });
    }
    const result = checked.data;
    if (result.ok) return result;
    if (result.killed) {
      const kills = await countKill(s, ref);
      attempt.logger.warn('the parser was killed on a document', { document: ref.documentId, kills });
      if (kills >= PARSER_LIMITS.KILLS_BEFORE_FAILURE) throw new DocFailure('parse_limit_exceeded', stage);
      continue;
    }
    throw new DocFailure(result.code, stage);
  }
}

/** The first pass's extraction, saved with the document's files so OCR and retries never pay twice. */
async function extract(s: Services, ref: DocumentRef, row: DocRow, attempt: Attempt): Promise<ExtractionFile> {
  const prefix = filePrefix(row);
  const saved = await loadExtraction(s, prefix);
  if (saved !== null) return saved;
  const bytes = await original(s, row);
  const result = await runParser(s, ref, attempt, 'extracting', 'internal_error', (extractor) =>
    extractor.extract({ bytes, type: row.type, langs: LANGS }, DOCUMENT_PARSE_LIMITS),
  );
  const pages = result.pages
    .map((page) => ({
      n: page.n,
      text: page.needsOcr === true ? '' : normalizeText(page.text),
      source: page.source,
      ...(page.confidence === undefined ? {} : { confidence: page.confidence }),
    }))
    .sort((a, b) => a.n - b.n);
  const scanned = result.pages.filter((page) => page.needsOcr === true).map((page) => page.n);
  const file: ExtractionFile = {
    version: 1,
    pages,
    warnings: result.warnings,
    ocrPending: scanned,
    ocrPages: scanned,
  };
  await saveExtraction(s, prefix, file).catch((error: unknown) => {
    throw new DocFailure('internal_error', 'extracting', { cause: error });
  });
  return file;
}

function filePrefix(row: DocRow): string {
  if (row.file_prefix === null) throw new DocFailure('internal_error', 'extracting');
  return row.file_prefix;
}

/** The chunks' vectors, in their order, null where the embedder failed (QUESTIONS.md Q43). */
interface Embedded {
  fingerprint: string;
  vectors: Array<number[] | null>;
}

/**
 * Embeds the chunks in batches, all with one embedder, reporting progress (7.6 "What we send"). When the
 * embedder fails, the chunks left go without a vector, unless the document has to be confirmed in an
 * external index, which takes a chunk only with its vector.
 */
async function embed(s: Services, ref: DocumentRef, chunks: readonly Chunk[], attempt: Attempt): Promise<Embedded> {
  const vectors: Embedded['vectors'] = [];
  let fingerprint: string | null = null;
  for (let at = 0; at < chunks.length; at += EMBED_BATCH) {
    checkSignal(attempt.signal, 'embedding');
    const texts = chunks.slice(at, at + EMBED_BATCH).map((chunk) => chunk.text);
    let batch: { fingerprint: string; vectors: number[][] };
    try {
      batch = await domain(s, 'failover').withFailover(
        'embeddings',
        async (embedder) => ({
          fingerprint: embedder.fingerprint,
          vectors: await embedder.embed(texts, { inputType: 'document' }),
        }),
        { orgId: ref.orgId },
      );
    } catch (error) {
      checkSignal(attempt.signal, 'embedding');
      if (await withKnowledge(s.db, ref.orgId, (tx) => waitsForExternalIndex(s, tx))) {
        throw new DocFailure('embedding_unavailable', 'embedding', { cause: error });
      }
      attempt.logger.warn('document saved by keyword only', {
        document: ref.documentId,
        cause: error instanceof VendorError ? error.kind : undefined,
      });
      return {
        fingerprint: fingerprint ?? s.adapters.adapterFor('embeddings').fingerprint,
        vectors: chunks.map((_, i) => vectors[i] ?? null),
      };
    }
    if (fingerprint !== null && batch.fingerprint !== fingerprint) {
      // The embeddings switched mid-document: vectors of two models can't share a generation.
      throw new DocFailure('embedding_unavailable', 'embedding');
    }
    fingerprint = batch.fingerprint;
    if (batch.vectors.length !== texts.length || !batch.vectors.every(isVector)) {
      throw new DocFailure('internal_error', 'embedding', {
        cause: new Error('the embedder answered malformed vectors'),
      });
    }
    vectors.push(...batch.vectors);
    await reportProgress(s, ref, percent(vectors.length, chunks.length));
  }
  if (fingerprint === null) throw new DocFailure('no_extractable_text', 'chunking');
  return { fingerprint, vectors };
}

/** Rows per insert statement when saving chunks and vectors. */
const INSERT_BATCH = 500;

/**
 * Saves the chunks and their vectors and makes the document ready, in one transaction that re-checks
 * it is still processing (7.7 "Processing writes re-check the document's status"). The chunks replace
 * any an earlier run saved. Each live generation gets every chunk: with its vector when the
 * generation holds this embedder's vectors, by keyword only otherwise (7.6 "Generations") or when the
 * embedder failed (Q43), and then the organization's re-embed is queued, which fills the generation of
 * the active embedder.
 *
 * External indexes get the change through the outbox, in the same transaction: the removal of the
 * chunks an earlier run saved, then an upsert of each new chunk in every external space of a
 * generation that holds its vector (src/outbox.ts). While an external index is the active one, the
 * document stays `processing` at stage `indexing`, progress 100, until its sync confirms the chunks
 * there (QUESTIONS.md Q16); the stage's event went out when indexing began, and the next is `ready`.
 */
async function save(
  s: Services,
  ref: DocumentRef,
  file: ExtractionFile,
  chunks: readonly Chunk[],
  embedded: Embedded,
  queueFill: Attempt['queueFill'],
): Promise<'ready' | 'indexing' | null> {
  return withKnowledge(s.db, ref.orgId, async (tx) => {
    const row = await claim(tx, ref.documentId, ['processing']);
    if (row === null) return null;
    const db = kdb(tx);
    const replaced = await db.deleteFrom('knowledge.chunks').where('doc_id', '=', ref.documentId).executeTakeFirst();
    if (Number(replaced.numDeletedRows) > 0) await queueRemoval(s.jobs.send, tx, ref.documentId);
    const generations = await liveGenerations(tx, embedded.fingerprint);
    const ids = chunks.map(() => newId('chunk', s.now().getTime()));
    for (let at = 0; at < chunks.length; at += INSERT_BATCH) {
      const slice = chunks.slice(at, at + INSERT_BATCH);
      await db
        .insertInto('knowledge.chunks')
        .values(
          slice.map((chunk, i) => ({
            id: ids[at + i] as string,
            org_id: ref.orgId,
            kind: 'document' as const,
            doc_id: ref.documentId,
            seq: chunk.seq,
            text: chunk.text,
            language: chunk.language,
            token_count: chunk.tokens,
            page: chunk.page,
            source: chunk.source,
            ocr_confidence: chunk.ocrConfidence,
          })),
        )
        .execute();
      for (const generation of generations) {
        const holds = generation.fingerprint === embedded.fingerprint;
        await db
          .insertInto('knowledge.vectors')
          .values(
            slice.map((_, i) => {
              const vector = holds ? (embedded.vectors[at + i] ?? null) : null;
              return {
                org_id: ref.orgId,
                chunk_id: ids[at + i] as string,
                generation: generation.generation,
                fingerprint: generation.fingerprint,
                embedding: vector === null ? null : vectorText(vector),
              };
            }),
          )
          .execute();
      }
    }
    const withVector = ids.filter((_, i) => embedded.vectors[i] !== null);
    const keywordOnly = withVector.length < ids.length;
    if (keywordOnly || generations.some((generation) => generation.fingerprint !== embedded.fingerprint)) {
      await queueFill(tx);
    }
    const queued = await queueUpserts(
      s.jobs.send,
      tx,
      withVector.map((chunkId) => ({ chunkId, docKey: ref.documentId })),
      generations
        .filter((generation) => generation.fingerprint === embedded.fingerprint)
        .map((generation) => generation.generation),
    );
    const warnings = keywordOnly ? [...file.warnings, KEYWORD_ONLY_WARNING] : file.warnings;
    const counted = { error: null, warnings, chunk_count: chunks.length };
    if (await waitsForExternalIndex(s, tx)) {
      await updateDocument(tx, ref.documentId, { ...counted, stage: 'indexing', progress: 100 });
      // The sync confirms it; the upserts queued it already unless no space holds its vectors (a re-embed).
      if (!queued) await queueSync(s.jobs.send, tx);
      return 'indexing';
    }
    const ready = await updateDocument(tx, ref.documentId, {
      ...counted,
      status: 'ready',
      stage: null,
      progress: null,
      progress_event_at: null,
    });
    await emitDocument(domain(s, 'events'), tx, 'knowledge_document.ready', ready);
    return 'ready';
  });
}

/** Chunking, embedding and indexing, once every page is read. */
async function finish(s: Services, ref: DocumentRef, file: ExtractionFile, attempt: Attempt): Promise<ProcessOutcome> {
  await enterStage(s, ref, 'chunking', null);
  checkSignal(attempt.signal, 'chunking');
  const chunks = chunkPages(file.pages);
  if (chunks.length === 0) throw new DocFailure('no_extractable_text', 'chunking');
  if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) throw new DocFailure('content_too_large', 'chunking');
  await enterStage(s, ref, 'embedding', 0);
  const embedded = await embed(s, ref, chunks, attempt);
  // While Postgres is the active index, the chunks are confirmed in it when they commit, so indexing is
  // that commit. An external active index confirms them through the outbox (7.6 "Writes"; QUESTIONS.md Q16).
  await enterStage(s, ref, 'indexing', null);
  checkSignal(attempt.signal, 'indexing');
  return (await save(s, ref, file, chunks, embedded, attempt.queueFill)) ?? 'stale';
}

// The two jobs' work ------------------------------------------------------------------------------

/**
 * The first pass (`knowledge.process`): claims a queued (or retried, processing) document, extracts
 * its text, and either queues its OCR pass or goes on to make it ready.
 */
export async function processDocument(s: Services, ref: DocumentRef, attempt: Attempt): Promise<ProcessOutcome> {
  return handled(s, ref, attempt, 'extracting', async () => {
    const claimed = await withKnowledge(s.db, ref.orgId, async (tx) => {
      const row = await claim(tx, ref.documentId, ['queued', 'processing']);
      if (row === null) return null;
      const updated = await updateDocument(tx, ref.documentId, {
        status: 'processing',
        stage: 'extracting',
        progress: null,
        attempts: row.attempts + 1,
        progress_event_at: s.now(),
      });
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.progress', updated);
      return updated;
    });
    if (claimed === null) return 'stale';
    const file = await extract(s, ref, claimed, attempt);
    const counted = { page_count: file.pages.length, ocr_page_count: file.ocrPages.length };
    if (file.ocrPending.length > 0) {
      const queued = await withKnowledge(s.db, ref.orgId, async (tx) => {
        const row = await claim(tx, ref.documentId, ['processing']);
        if (row === null) return false;
        const done = file.ocrPages.length - file.ocrPending.length;
        const updated = await updateDocument(tx, ref.documentId, {
          ...counted,
          progress: percent(done, file.ocrPages.length),
          progress_event_at: s.now(),
        });
        await emitDocument(domain(s, 'events'), tx, 'knowledge_document.progress', updated);
        await attempt.queueOcr(tx);
        return true;
      });
      return queued ? 'ocr_queued' : 'stale';
    }
    await withKnowledge(s.db, ref.orgId, async (tx) => {
      if ((await claim(tx, ref.documentId, ['processing'])) === null) throw new Stopped();
      await updateDocument(tx, ref.documentId, counted);
    });
    return finish(s, ref, file, attempt);
  });
}

/**
 * The OCR pass (`knowledge.ocr`): reads each scanned page, one at a time, saving after each so a
 * retry resumes where it stopped, then finishes the document as the first pass would.
 */
export async function ocrDocument(s: Services, ref: DocumentRef, attempt: Attempt): Promise<ProcessOutcome> {
  return handled(s, ref, attempt, 'extracting', async () => {
    const claimed = await withKnowledge(s.db, ref.orgId, async (tx) => {
      const row = await claim(tx, ref.documentId, ['processing']);
      if (row === null) return null;
      return updateDocument(tx, ref.documentId, { attempts: row.attempts + 1 });
    });
    if (claimed === null) return 'stale';
    const prefix = filePrefix(claimed);
    const file = await loadExtraction(s, prefix);
    // The first pass saved the file before queueing this job; without it, start over there.
    if (file === null) throw new DocFailure('internal_error', 'extracting');
    if (file.ocrPending.length > 0) {
      const bytes = await original(s, claimed);
      const total = file.ocrPages.length;
      while (file.ocrPending.length > 0) {
        const n = file.ocrPending[0] as number;
        const result = await runParser(s, ref, attempt, 'extracting', 'ocr_failed', (extractor) =>
          extractor.ocr({ bytes, pages: [n], langs: LANGS }, DOCUMENT_PARSE_LIMITS),
        );
        const read = result.pages.find((page) => page.n === n);
        const page = file.pages.find((p) => p.n === n);
        if (page !== undefined) {
          page.text = read === undefined ? '' : normalizeText(read.text);
          page.source = 'ocr';
          if (read?.confidence !== undefined) page.confidence = read.confidence;
        }
        file.warnings = [...file.warnings, ...result.warnings].slice(0, 1000);
        file.ocrPending = file.ocrPending.slice(1);
        await saveExtraction(s, prefix, file).catch((error: unknown) => {
          throw new DocFailure('internal_error', 'extracting', { cause: error });
        });
        await reportProgress(s, ref, percent(total - file.ocrPending.length, total));
      }
    }
    if (file.pages.every((page) => page.text.trim() === '')) throw new DocFailure('no_extractable_text', 'extracting');
    return finish(s, ref, file, attempt);
  });
}

/**
 * Runs one job's work and settles a failure on the document (7.7 "Errors"): a final failure, or any
 * failure on the job's last attempt, fails the document and ends the job; a retryable one before that
 * keeps it processing with the error as its last one, and throws for the job to retry.
 */
async function handled(
  s: Services,
  ref: DocumentRef,
  attempt: Attempt,
  firstStage: DocStage,
  work: () => Promise<ProcessOutcome>,
): Promise<ProcessOutcome> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Stopped) return 'stale';
    const failure =
      error instanceof DocFailure ? error : new DocFailure('internal_error', firstStage, { cause: error });
    if (!(error instanceof DocFailure)) {
      attempt.logger.error('document processing failed unexpectedly', {
        document: ref.documentId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
    const stage = failure.stage;
    const final = !failure.retryable || attempt.last;
    const next = failure.retryable ? (final ? RETRIES_USED_UP : RETRYING) : '';
    const docError = { code: failure.code, message: `${failure.message}${next}`, retryable: failure.retryable, stage };
    const settled = await withKnowledge(s.db, ref.orgId, async (tx) => {
      const row = await claim(tx, ref.documentId, ['processing', 'queued']);
      if (row === null) return false;
      if (final) {
        const failed = await updateDocument(tx, ref.documentId, {
          status: 'failed',
          stage: null,
          progress: null,
          error: docError,
          progress_event_at: null,
        });
        await emitDocument(domain(s, 'events'), tx, 'knowledge_document.failed', failed);
      } else {
        const retrying = await updateDocument(tx, ref.documentId, {
          status: 'processing',
          stage: row.stage ?? stage,
          error: docError,
          progress_event_at: s.now(),
        });
        await emitDocument(domain(s, 'events'), tx, 'knowledge_document.progress', retrying);
      }
      return true;
    });
    attempt.logger.warn('document processing failed', {
      document: ref.documentId,
      code: failure.code,
      final,
      cause: failure.cause instanceof VendorError ? failure.cause.kind : undefined,
    });
    if (!settled) return 'stale';
    if (final) return 'failed';
    throw failure;
  }
}
