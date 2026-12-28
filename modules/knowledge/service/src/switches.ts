// W1-KNOW's dead man's switches (design 13.4 "Detection"; contracts `DEAD_MANS_SWITCHES`, QUESTIONS.md
// Q269; this package's QUESTIONS.md Q41; migration 20261210070000_knowledge_dead_mans_switches.sql):
// - `search_outbox`: every minute, the age of the oldest index outbox row not applied, 0 when none waits;
// - `queued_document`: every minute, the wait of the oldest document queued for processing, 0 when none;
// - `storage_reconciler`: a beat once a daily drift run has finished every organization it queued, the
//   storage reconciliation (7.7 "Orphans") with it.
// Each is saved with packages/db's `reportDeadMansSwitch`, in a transaction of its own, and never fails
// the work: a report that can't be saved leaves its switch to go stale, which pages. Ages are measured
// by the database's clock, which stamps the rows measured and times the reports.

import type { Services } from '@devresponse/voice-api-kit';
import type { DeadMansSwitchName, OrgId } from '@devresponse/voice-contracts';
import { orgDb, platformDb, reportDeadMansSwitch, withOrg, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import type { KnowledgeDatabase } from './tables.ts';

/** The waits the per-minute job reports, in milliseconds. */
export interface Waits {
  /** The age of the oldest index outbox row not applied (`search_outbox`), 0 when none waits. */
  searchOutboxMs: number;
  /** The wait of the oldest document queued for processing (`queued_document`), 0 when none waits. */
  queuedDocumentMs: number;
}

/**
 * Both waits, across every organization, as the platform. Each is measured to `clock_timestamp()`, the
 * database's time as the statement runs, so a row committed before it is never younger than 0: an
 * outbox row from its `created_at`, a document from its `updated_at`, the time it was queued (created,
 * or sent back to be processed again; nothing else changes a queued document).
 */
export async function measureWaits(s: Pick<Services, 'db'>): Promise<Waits> {
  const result = await withPlatform(s.db, (tx) =>
    sql<{ outbox_ms: string; queued_ms: string }>`
      SELECT
        (SELECT coalesce(floor(extract(epoch FROM clock_timestamp() - min(created_at)) * 1000), 0)
           FROM kb_index_outbox WHERE applied_at IS NULL)::bigint AS outbox_ms,
        (SELECT coalesce(floor(extract(epoch FROM clock_timestamp() - min(updated_at)) * 1000), 0)
           FROM kb_docs WHERE status = 'queued')::bigint AS queued_ms
    `.execute(platformDb<KnowledgeDatabase>(tx)),
  );
  const row = result.rows[0];
  return {
    searchOutboxMs: Math.max(0, Number(row?.outbox_ms ?? 0)),
    queuedDocumentMs: Math.max(0, Number(row?.queued_ms ?? 0)),
  };
}

/** Saves one report; a report that can't be saved is logged, and its switch goes stale and pages. */
async function report(s: Pick<Services, 'db' | 'logger'>, name: DeadMansSwitchName, ageMs = 0): Promise<boolean> {
  const saved = await reportDeadMansSwitch(s.db, name, ageMs);
  if (!saved) s.logger.warn('knowledge.switch_unreported', { switch: name, age_ms: ageMs });
  return saved;
}

/**
 * The per-minute report of `search_outbox` and `queued_document`. A measurement that fails throws and
 * reports neither, so both go stale and page after 5 minutes, as a database the job can't read should.
 */
export async function reportWaits(s: Pick<Services, 'db' | 'logger'>): Promise<Waits> {
  const waits = await measureWaits(s);
  await report(s, 'search_outbox', waits.searchOutboxMs);
  await report(s, 'queued_document', waits.queuedDocumentMs);
  return waits;
}

/** A daily drift run, as `knowledge.drift` hands it to each organization's job. */
export interface DriftRun {
  /** The `knowledge.drift` job's ID, the same across its retries, so a retry continues its run. */
  id: string;
  /** How many organizations the run queued. */
  orgs: number;
}

/** Reports the `storage_reconciler` beat for a run that has finished every organization it queued. */
export async function beatStorageReconciler(s: Pick<Services, 'db' | 'logger'>, run: DriftRun): Promise<boolean> {
  const saved = await report(s, 'storage_reconciler');
  if (saved) s.logger.info('knowledge drift run finished', { run_id: run.id, orgs: run.orgs });
  return saved;
}

/**
 * Records that `orgId` finished `run`, once every step of its drift job is done, then counts the
 * organizations that finished the run, after that commit: whichever finds every organization of the run
 * done beats `storage_reconciler`. Two finishing together may both find it and both beat, which is one
 * report saved twice. A run an organization's job never finishes (it failed for good, or the job of an
 * earlier run was still waiting and took the run's place) never beats, and the switch pages after 26
 * hours. Answers whether the run is done.
 */
export async function finishDriftRun(
  s: Pick<Services, 'db' | 'logger'>,
  orgId: OrgId,
  run: DriftRun,
): Promise<boolean> {
  await withOrg(s.db, orgId, (tx) =>
    orgDb<KnowledgeDatabase>(tx)
      .insertInto('kb_drift_state')
      .values({ org_id: orgId, run_id: run.id })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ run_id: run.id, finished_at: sql`now()` }))
      .execute(),
  );
  const done = await withPlatform(s.db, async (tx) => {
    const row = await platformDb<KnowledgeDatabase>(tx)
      .selectFrom('kb_drift_state')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('run_id', '=', run.id)
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  });
  if (done < run.orgs) return false;
  await beatStorageReconciler(s, run);
  return true;
}
