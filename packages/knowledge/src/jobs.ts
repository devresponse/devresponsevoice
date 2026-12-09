// W1-KNOW's jobs (AGENTS.md rule 4; packages/jobs README): a document's first pass and its OCR pass
// (7.7 "Lifecycle", "Scanned PDF pages"), and the vector of a FAQ's or service's chunk (7.6). Each is
// sent in the transaction that makes its work exist, keyed by the document or the fact, so a resend
// while one waits is dropped.

import { jobServices } from '@devresponse/voice-api-kit';
import type { OrgTransaction } from '@devresponse/voice-contracts';
import { defineJob, type JobContext, type JobDefinition, type JobRetry, type JobSender } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { embedFactChunk, type FactRef } from './fact-chunks.ts';
import { type Attempt, type DocumentRef, ocrDocument, processDocument } from './processing.ts';

const DocumentJobData = z.strictObject({ orgId: z.string().min(1), documentId: z.string().min(1) });

/** Automatic retries inside `processing` (7.7): after the last, the document fails and may be reprocessed. */
const PROCESS_RETRY: Partial<JobRetry> = { limit: 3, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 };

function attemptOf(job: JobContext<DocumentRef>, retry: Readonly<JobRetry>): Omit<Attempt, 'queueOcr'> {
  return { last: job.attempt > retry.limit, signal: job.signal, logger: job.logger };
}

/**
 * The OCR pass: its own queue, one page at a time and one document at a time per runner, so scanned
 * pages never hold up the first passes (7.7 "a separate OCR queue with low concurrency"; QUESTIONS.md Q12).
 */
export const ocrDocumentJob: JobDefinition<typeof DocumentJobData> = defineJob({
  name: 'knowledge.ocr',
  data: DocumentJobData,
  policy: 'stately',
  concurrency: 1,
  // Each page may take the per-page timeout twice (two kills) on a long document.
  timeoutSeconds: 3_600,
  retry: PROCESS_RETRY,
  async run(job) {
    const outcome = await ocrDocument(jobServices(job), job.data, {
      ...attemptOf(job, ocrDocumentJob.retry),
      queueOcr: async () => {},
    });
    job.logger.info('document OCR pass done', { document: job.data.documentId, outcome });
  },
});

/** Sends the OCR pass in the caller's transaction (it then exists only if that commits). */
export async function queueOcr(send: JobContext<unknown>['send'], tx: OrgTransaction, ref: DocumentRef): Promise<void> {
  await send(ocrDocumentJob, ref, { tx, singletonKey: ref.documentId });
}

/**
 * A document's first pass: extraction, then chunking, embedding and indexing, unless scanned pages
 * send it to the OCR queue first. Two at a time per runner, as the parser takes "one or two files at a
 * time" (PARSER_LIMITS.FILES_AT_ONCE_MAX).
 */
export const processDocumentJob: JobDefinition<typeof DocumentJobData> = defineJob({
  name: 'knowledge.process',
  data: DocumentJobData,
  policy: 'stately',
  concurrency: 2,
  // The parser's 60 s twice (two kills), then embedding a large document.
  timeoutSeconds: 900,
  retry: PROCESS_RETRY,
  async run(job) {
    const outcome = await processDocument(jobServices(job), job.data, {
      ...attemptOf(job, processDocumentJob.retry),
      queueOcr: (tx) => queueOcr(job.send, tx, job.data),
    });
    job.logger.info('document first pass done', { document: job.data.documentId, outcome });
  },
});

const FactJobData = z.strictObject({ orgId: z.string().min(1), factId: z.string().min(1) });

/**
 * A FAQ's or service's chunk gets its vector (src/fact-chunks.ts; QUESTIONS.md Q21). Until it does,
 * search finds the chunk by keyword. Retried while the embedder fails; a fact changed again meanwhile
 * is embedded by the job its change queued.
 */
export const embedFactJob: JobDefinition<typeof FactJobData> = defineJob({
  name: 'knowledge.embed_fact',
  data: FactJobData,
  policy: 'stately',
  timeoutSeconds: 120,
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 900 },
  async run(job) {
    const outcome = await embedFactChunk(jobServices(job), job.data);
    job.logger.info('fact chunk embedded', { fact: job.data.factId, outcome });
  },
});

/** Sends the fact's embedding in the caller's transaction (it then exists only if that commits). */
export async function queueFactEmbedding(send: JobSender, tx: OrgTransaction, ref: FactRef): Promise<void> {
  await send(embedFactJob, ref, { tx, singletonKey: ref.factId });
}

export const jobs = [processDocumentJob, ocrDocumentJob, embedFactJob];
