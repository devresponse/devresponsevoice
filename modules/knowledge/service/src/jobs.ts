// W1-KNOW's jobs (AGENTS.md rule 4; packages/jobs README): a document's first pass and its OCR pass
// (7.7 "Lifecycle", "Scanned PDF pages"), the vector of a FAQ's or service's chunk (7.6), a document's
// deletion with its recheck and hourly sweep (7.7 "Deletion"), the re-embed after an embeddings switch
// (7.6 "Generations"), the index outbox's sync with its sweep (7.6 "Writes"; src/outbox.ts), the
// daily drift job (7.6 "Drift", 7.7 "Orphans"), and the per-minute report of two dead man's switches
// (13.4; src/switches.ts). Each is sent in the transaction that makes its work exist, keyed by the
// document, the fact, the deletion or the organization, so a resend while one waits is dropped.

import { jobServices } from '@devresponse/voice-api-kit';
import { BINDING_LOOKUP, type OrgTransaction, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { defineJob, type JobContext, type JobDefinition, type JobRetry, type JobSender } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { type DocumentDeletionTask, overdue, recheckDeletion, runDeletion, runningDeletions } from './deletion.ts';
import { driftOrg, driftOrgs } from './drift.ts';
import { embedFactChunk, type FactRef } from './fact-chunks.ts';
import { indexSyncJob, orgsBehind } from './outbox.ts';
import { type Attempt, type DocumentRef, ocrDocument, processDocument } from './processing.ts';
import { reembedOrg, reembedOrgs } from './reembed.ts';
import { beatStorageReconciler, finishDriftRun, reportWaits } from './switches.ts';

const DocumentJobData = z.strictObject({ orgId: z.string().min(1), documentId: z.string().min(1) });

/** Automatic retries inside `processing` (7.7): after the last, the document fails and may be reprocessed. */
const PROCESS_RETRY: Partial<JobRetry> = { limit: 3, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 };

function attemptOf(job: JobContext<DocumentRef>, retry: Readonly<JobRetry>): Omit<Attempt, 'queueOcr'> {
  return {
    last: job.attempt > retry.limit,
    signal: job.signal,
    logger: job.logger,
    queueFill: (tx) => queueReembed(job.send, tx, job.data.orgId),
  };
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
    const outcome = await embedFactChunk(jobServices(job), job.data, (tx) =>
      queueReembed(job.send, tx, job.data.orgId),
    );
    job.logger.info('fact chunk embedded', { fact: job.data.factId, outcome });
  },
});

/** Sends the fact's embedding in the caller's transaction (it then exists only if that commits). */
export async function queueFactEmbedding(send: JobSender, tx: OrgTransaction, ref: FactRef): Promise<void> {
  await send(embedFactJob, ref, { tx, singletonKey: ref.factId });
}

// Deletion (7.7 "Deletion"; src/deletion.ts) -------------------------------------------------------

const DeletionJobData = z.strictObject({
  orgId: z.string().min(1),
  deletionId: z.string().min(1),
  documentId: z.string().min(1),
});

/** The longest a processing attempt runs: the longer of its two jobs' timeouts, the OCR pass's. */
export const LONGEST_PROCESSING_MS = Math.max(processDocumentJob.timeoutSeconds, ocrDocumentJob.timeoutSeconds) * 1_000;

/**
 * When the recheck runs, counted from the deletion's request: an attempt that was working on the
 * document then has ended, its last write (an OCR page's saved text) included (QUESTIONS.md Q28).
 */
export const DELETION_RECHECK_AFTER_MS = LONGEST_PROCESSING_MS + 600_000;

/**
 * Steps 2 to 5 once more for a verified deletion, after DELETION_RECHECK_AFTER_MS, so a write that raced
 * the deletion is caught (7.7). Queued in the transaction that verifies the deletion.
 */
export const recheckDeletionJob: JobDefinition<typeof DeletionJobData> = defineJob({
  name: 'knowledge.recheck_deletion',
  data: DeletionJobData,
  policy: 'exclusive',
  timeoutSeconds: 900,
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    const outcome = await recheckDeletion(jobServices(job), job.data);
    job.logger.info('document deletion rechecked', { deletion: job.data.deletionId, outcome });
  },
});

/**
 * A document's deletion, steps 2 to 5 (src/deletion.ts), keyed by the deletion so one run of it waits
 * or works at a time. Sent with the `deletions` row that starts it, and by every sweep while it runs.
 * Each step is safe to run twice, so a failed attempt is tried again, for about a day; one that still
 * fails is a dead letter (`job.dead`), and the next sweep queues it again.
 */
export const deleteDocumentJob: JobDefinition<typeof DeletionJobData> = defineJob({
  name: 'knowledge.delete_document',
  data: DeletionJobData,
  policy: 'exclusive',
  timeoutSeconds: 900,
  retry: { limit: 30, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    const outcome = await runDeletion(
      jobServices(job),
      job.data,
      async (tx, task, at) => {
        await job.send(recheckDeletionJob, task, { tx, singletonKey: task.deletionId, startAfter: at });
      },
      DELETION_RECHECK_AFTER_MS,
    );
    job.logger.info('document deletion done', { deletion: job.data.deletionId, outcome });
  },
});

/** Sends a deletion's steps 2 to 5 in the caller's transaction (it then exists only if that commits). */
export async function queueDeletion(send: JobSender, tx: OrgTransaction, task: DocumentDeletionTask): Promise<void> {
  await send(deleteDocumentJob, task, { tx, singletonKey: task.deletionId });
}

const SweepJobData = z.strictObject({});

/**
 * Every hour, at 23 minutes past: queues every `running` document deletion again, including those a
 * restore's replay wrote back (infra QUESTIONS.md Q2), and logs as an error each one running past what
 * the privacy notice promises (DELETION_AND_BACKUPS.ACTIVE_SYSTEMS_PURGE_WITHIN_MS). A failed run is
 * the next hour's to repeat.
 */
export const sweepDeletionsJob: JobDefinition<typeof SweepJobData> = defineJob({
  name: 'knowledge.deletion_sweep',
  data: SweepJobData,
  policy: 'exclusive',
  timeoutSeconds: 300,
  retry: { limit: 0 },
  schedules: [{ cron: '23 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const s = jobServices(job);
    const running = await runningDeletions(s);
    const now = s.now();
    let late = 0;
    for (const deletion of running) {
      const { requestedAt, ...task } = deletion;
      await job.send(deleteDocumentJob, task, { singletonKey: task.deletionId });
      if (overdue(deletion, now)) {
        late += 1;
        job.logger.error('knowledge.deletion_overdue', {
          org_id: task.orgId,
          deletion_id: task.deletionId,
          document_id: task.documentId,
          requested_at: requestedAt.toISOString(),
        });
      }
    }
    job.logger.info('document deletion sweep done', { running: running.length, overdue: late });
  },
});

// Re-embed (7.1 "Embeddings", 7.6 "Generations"; src/reembed.ts) -------------------------------------

const OrgJobData = z.strictObject({ orgId: z.string().min(1) });

/**
 * The organization's re-embed (src/reembed.ts): fills its generation of the active embedder with that
 * embedder's vectors, starting one when none holds them, flips to it once complete, and deletes the
 * vectors of retired generations. One waits and one runs per organization, so a switch or a write
 * made while it runs gets one more run after it. A failed run resumes from its last saved batch.
 */
export const reembedOrgJob: JobDefinition<typeof OrgJobData> = defineJob({
  name: 'knowledge.reembed_org',
  data: OrgJobData,
  policy: 'stately',
  timeoutSeconds: 3_600,
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    const result = await reembedOrg(jobServices(job), job.data.orgId);
    job.logger.info('knowledge re-embed done', { org: job.data.orgId, ...result });
  },
});

/** Sends the organization's re-embed in the caller's transaction (it then exists only if that commits). */
export async function queueReembed(send: JobSender, tx: OrgTransaction, orgId: string): Promise<void> {
  await send(reembedOrgJob, { orgId }, { tx, singletonKey: orgId });
}

/** Queues the re-embed of every organization with knowledge, after an embeddings switch. */
export const reembedJob: JobDefinition<typeof SweepJobData> = defineJob({
  name: 'knowledge.reembed',
  data: SweepJobData,
  policy: 'stately',
  timeoutSeconds: 900,
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 900 },
  async run(job) {
    const orgs = await reembedOrgs(jobServices(job));
    for (const orgId of orgs) await job.send(reembedOrgJob, { orgId }, { singletonKey: orgId });
    job.logger.info('knowledge re-embed queued', { orgs: orgs.length });
  },
});

/**
 * How long after a switch the re-embed starts: by then every process's adapter lookup has read the new
 * binding (BINDING_LOOKUP.CACHE_TTL_MS), so the re-embed embeds with the adapter switched to.
 */
export const REEMBED_AFTER_SWITCH_MS = 2 * BINDING_LOOKUP.CACHE_TTL_MS;

/** What the switch effect reads of W1-FAIL's `SwitchMade` (modules/ops/failover src/alerts.ts). */
export interface EmbeddingsSwitch {
  from: string;
  to: string;
  at: Date;
}

/**
 * The `embeddings` entry of W1-FAIL's `SwitchEffects` (7.3: "for embeddings, queues the re-embed";
 * modules/ops/failover QUESTIONS.md Q14), which the integrator passes to `createFailoverServices({ effects })`:
 * after every switch of the embeddings, automatic, an operator's failover or a switch back, it queues
 * the re-embed of every organization, REEMBED_AFTER_SWITCH_MS after the switch. Each organization's run
 * reads the binding then, so two switches in a row re-embed once, with the adapter switched to last.
 */
export function embeddingsSwitchEffect(send: JobSender): (made: EmbeddingsSwitch) => Promise<void> {
  return async (made) => {
    await send(reembedJob, {}, { startAfter: new Date(made.at.getTime() + REEMBED_AFTER_SWITCH_MS) });
  };
}

// The index outbox (7.6 "Writes", "Freshness"; src/outbox.ts) ----------------------------------------

/**
 * Every 5 minutes: queues the sync of each organization the index outbox has work for (`orgsBehind`):
 * rows a sync that went to the dead letters left behind, documents waiting for the active index, a
 * space waiting for its verification, and a space to start in an external index made Ready or Live
 * (QUESTIONS.md Q39). Nothing while Postgres is the only index. A failed run is the next one's to repeat.
 */
export const indexSweepJob: JobDefinition<typeof SweepJobData> = defineJob({
  name: 'knowledge.index_sweep',
  data: SweepJobData,
  policy: 'exclusive',
  timeoutSeconds: 240,
  retry: { limit: 0 },
  schedules: [{ cron: '*/5 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const orgs = await orgsBehind(jobServices(job));
    for (const orgId of orgs) await job.send(indexSyncJob, { orgId }, { singletonKey: orgId });
    if (orgs.length > 0) job.logger.info('knowledge index sync queued', { orgs: orgs.length });
  },
});

// Drift (7.6 "Drift"; 7.7 "Orphans"; src/drift.ts) ---------------------------------------------------

/**
 * Objects younger than this are never taken for orphans (7.7 "Orphans": "older than the longest
 * processing time plus the staging window"; QUESTIONS.md Q32): the staging window is the time an upload
 * finished but never attached keeps its folder, UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS.
 */
export const ORPHAN_AFTER_MS = LONGEST_PROCESSING_MS + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS;

const DriftOrgJobData = z.strictObject({
  orgId: z.string().min(1),
  /** The daily run that queued it (src/switches.ts `DriftRun`); none when queued outside one. */
  run: z.strictObject({ id: z.string().min(1), orgs: z.number().int().min(1) }).optional(),
});

/**
 * The drift job's work for one organization (src/drift.ts), keyed by the organization so one run of it
 * waits or works at a time. Every step is safe to run twice; a failed run is tried again. Once every
 * step is done, it records the daily run that queued it, and the last organization of the run to finish
 * beats the `storage_reconciler` switch (src/switches.ts).
 */
export const driftOrgJob: JobDefinition<typeof DriftOrgJobData> = defineJob({
  name: 'knowledge.drift_org',
  data: DriftOrgJobData,
  policy: 'exclusive',
  timeoutSeconds: 1_800,
  retry: { limit: 3, delaySeconds: 300, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    const s = jobServices(job);
    const counts = await driftOrg(s, job.data.orgId, {
      orphanAfterMs: ORPHAN_AFTER_MS,
      queueEmbedding: (tx, ref) => queueFactEmbedding(job.send, tx, ref),
      queueReembed: async (orgId) => {
        await job.send(reembedOrgJob, { orgId }, { singletonKey: orgId });
      },
    });
    job.logger.info('knowledge drift done', { org: job.data.orgId, ...counts });
    if (job.data.run !== undefined) await finishDriftRun(s, job.data.orgId, job.data.run);
  },
});

/**
 * Every day at 04:13 UTC: queues the drift job of every organization (`driftOrgs`), each with the run,
 * whose ID is this job's, so a retry continues the same run. A failed run is tried twice more. A run
 * with no organization to visit is done at once, and beats `storage_reconciler` itself.
 */
export const driftJob: JobDefinition<typeof SweepJobData> = defineJob({
  name: 'knowledge.drift',
  data: SweepJobData,
  policy: 'exclusive',
  timeoutSeconds: 900,
  retry: { limit: 2, delaySeconds: 900, backoff: false },
  schedules: [{ cron: '13 4 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const s = jobServices(job);
    const orgs = await driftOrgs(s);
    for (const orgId of orgs) {
      await job.send(driftOrgJob, { orgId, run: { id: job.id, orgs: orgs.length } }, { singletonKey: orgId });
    }
    job.logger.info('knowledge drift queued', { orgs: orgs.length });
    if (orgs.length === 0) await beatStorageReconciler(s, { id: job.id, orgs: 0 });
  },
});

// Dead man's switches (13.4 "Detection"; src/switches.ts) -------------------------------------------

/**
 * Every minute, as the platform: reports `search_outbox`, the age of the oldest index outbox row not
 * applied, and `queued_document`, the wait of the oldest document queued for processing, each 0 when
 * none waits, by the database's clock. No retries: the next minute is the retry, and a switch with no
 * report for 5 minutes pages.
 */
export const deadMansSwitchesJob: JobDefinition<typeof SweepJobData> = defineJob({
  name: 'knowledge.dead_mans_switches',
  data: SweepJobData,
  policy: 'exclusive',
  timeoutSeconds: 50,
  retry: { limit: 0 },
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await reportWaits(jobServices(job));
  },
});

export const jobs = [
  processDocumentJob,
  ocrDocumentJob,
  embedFactJob,
  deleteDocumentJob,
  recheckDeletionJob,
  sweepDeletionsJob,
  reembedJob,
  reembedOrgJob,
  indexSyncJob,
  indexSweepJob,
  driftJob,
  driftOrgJob,
  deadMansSwitchesJob,
];
