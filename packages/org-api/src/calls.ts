// Calls (design 10.4 "Calls"; 12 "Retention"; contracts Q252). The list is newest first and leaves
// archived calls out unless asked for them. A recording is served by redirecting to a signed URL from
// the store that holds it (7.1 "reads try both"). Deleting a call removes its row in one `DELETE`,
// which takes its legs, turns, state and commands with it and keeps its usage (packages/db SCHEMA.md,
// `calls`), and queues the deletion of its recording object in every store in the same transaction
// (`calls.delete_recording`, jobs.ts), which pg-boss retries while a store fails (QUESTIONS.md Q25).

import type { Services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction, storesThatMayHold, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { type CallsTable, orgDb, withOrg } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';

export type CallRow = Selectable<CallsTable>;

/** The statuses the API shows (CallStatusSchema). */
const API_STATUSES = ['ringing', 'in_progress', 'ended', 'failed'] as const;
export type ApiStatus = (typeof API_STATUSES)[number];

/**
 * A call's status as the API shows it (QUESTIONS.md Q23): the stored code when it is one of the API's,
 * otherwise read from the call's times, since `calls.status` is the call packages' open vocabulary.
 */
export function apiStatus(row: Pick<CallRow, 'status' | 'answered_at' | 'ended_at'>): ApiStatus {
  if ((API_STATUSES as readonly string[]).includes(row.status)) return row.status as ApiStatus;
  if (row.ended_at !== null) return 'ended';
  return row.answered_at === null ? 'ringing' : 'in_progress';
}

/** A call as the API shows it (CallSchema). */
export function callJson(row: CallRow) {
  return {
    id: row.id,
    direction: row.direction,
    from: row.from_number,
    to: row.to_number,
    agent_id: row.agent_id,
    contact_id: null as string | null,
    task_id: row.task_id,
    engine: row.engine,
    // Null until the carrier is known: shown as an empty code (QUESTIONS.md Q24).
    carrier: row.carrier ?? '',
    route: row.route,
    status: apiStatus(row),
    outcome: row.outcome,
    started_at: row.started_at.toISOString(),
    answered_at: row.answered_at?.toISOString() ?? null,
    ended_at: row.ended_at?.toISOString() ?? null,
    billed_seconds: row.billed_seconds,
    summary: row.summary,
    has_recording: row.recording_key !== null,
    archived_at: row.archived_at?.toISOString() ?? null,
  };
}

export interface CallFilter {
  direction?: 'inbound' | 'outbound' | undefined;
  outcome?: string | undefined;
  engine?: string | undefined;
  carrier?: string | undefined;
  /** True: archived calls only. False or left out: the others (Q252). `any`: both (the operator's list). */
  archived?: boolean | 'any' | undefined;
  /** Operators only: one organization's calls. */
  orgId?: string | undefined;
  /** The status as the API shows it (`apiStatus`). */
  status?: ApiStatus | undefined;
  route?: string | undefined;
}

/** `apiStatus` in SQL, for filtering. */
const API_STATUS_SQL = sql<string>`case
  when status in ('ringing', 'in_progress', 'ended', 'failed') then status
  when ended_at is not null then 'ended'
  when answered_at is null then 'ringing'
  else 'in_progress' end`;

/** Where the next page starts: the last call's start time and ID. */
export interface CallPosition {
  at: string;
  id: string;
}

/**
 * A page of calls, newest first, over any query builder: an organization's own (`orgDb`) or the
 * operator's across organizations (`platformDb`, `/v1/ops/calls`).
 */
export async function pageCalls(
  // biome-ignore lint/suspicious/noExplicitAny: orgDb and platformDb are both Kysely<VoiceDatabase> under different brands.
  db: Kysely<any>,
  filter: CallFilter,
  options: { limit: number; after?: CallPosition | undefined },
): Promise<{ items: CallRow[]; next: CallPosition | null }> {
  let query = db
    .selectFrom('calls')
    .selectAll()
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(options.limit + 1);
  if (filter.orgId !== undefined) query = query.where('org_id', '=', filter.orgId);
  if (filter.direction !== undefined) query = query.where('direction', '=', filter.direction);
  if (filter.outcome !== undefined) query = query.where('outcome', '=', filter.outcome);
  if (filter.engine !== undefined) query = query.where('engine', '=', filter.engine);
  if (filter.carrier !== undefined) query = query.where('carrier', '=', filter.carrier);
  if (filter.route !== undefined) query = query.where('route', '=', filter.route);
  if (filter.status !== undefined) query = query.where(API_STATUS_SQL, '=', filter.status);
  if (filter.archived !== 'any') query = query.where('archived_at', filter.archived === true ? 'is not' : 'is', null);
  const after = options.after;
  if (after !== undefined) {
    const at = new Date(after.at);
    query = query.where((eb) =>
      eb.or([eb('started_at', '<', at), eb.and([eb('started_at', '=', at), eb('id', '<', after.id)])]),
    );
  }
  const rows = (await query.execute()) as CallRow[];
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return {
    items,
    next: rows.length > options.limit && last !== undefined ? { at: last.started_at.toISOString(), id: last.id } : null,
  };
}

function notFound(): DomainError {
  return new DomainError('not_found', 'No call with that ID in this organization.');
}

export async function requireCall(tx: OrgTransaction, id: string): Promise<CallRow> {
  const row = await orgDb(tx).selectFrom('calls').selectAll().where('id', '=', id).executeTakeFirst();
  if (row === undefined) throw notFound();
  return row;
}

/** A call with its turns and legs (CallDetailSchema). */
export async function callDetail(tx: OrgTransaction, id: string) {
  const row = await requireCall(tx, id);
  const db = orgDb(tx);
  const turns = await db
    .selectFrom('call_turns')
    .select(['seq', 'speaker', 'text', 'at_ms'])
    .where('call_id', '=', id)
    .orderBy('seq')
    .execute();
  const legs = await db
    .selectFrom('call_attempt_legs')
    .select(['route', 'failure_class', 'detail', 'started_at'])
    .where('call_id', '=', id)
    .orderBy('seq')
    .execute();
  return {
    ...callJson(row),
    turns: turns.map((turn) => ({ seq: turn.seq, speaker: turn.speaker, text: turn.text, at_ms: turn.at_ms })),
    legs: legs.map((leg) => ({
      route: leg.route,
      failure_class: leg.failure_class,
      detail: leg.detail,
      at: leg.started_at.toISOString(),
    })),
  };
}

/** A signed URL to the call's recording, from the first store that holds it (10.4). */
export async function recordingUrl(s: Services, orgId: string, id: string): Promise<string> {
  const row = await withOrg(s.db, orgId, (tx) => requireCall(tx, id));
  if (row.recording_key === null) throw new DomainError('not_found', 'This call has no recording.');
  for (const { adapter } of storesThatMayHold(s.adapters)) {
    if ((await adapter.head(row.recording_key)) !== null) {
      return adapter.signGet(row.recording_key, UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
    }
  }
  s.logger.warn('a call names a recording that is in no store', { call: row.id });
  throw new DomainError('not_found', 'This call has no recording.');
}

/** Archives the call (Q252); archiving one already archived keeps its first time. */
export async function archiveCall(s: Services, tx: OrgTransaction, id: string): Promise<CallRow> {
  const row = await requireCall(tx, id);
  if (row.archived_at !== null) return row;
  return orgDb(tx)
    .updateTable('calls')
    .set({ archived_at: s.now() })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Deletes every copy of an object, in every store; answers the stores that failed. */
export async function deleteEverywhere(s: Services, key: string): Promise<string[]> {
  const failed: string[] = [];
  for (const { id, adapter } of storesThatMayHold(s.adapters)) {
    try {
      await adapter.delete(key);
    } catch (error) {
      failed.push(id);
      s.logger.error('an object could not be deleted from a store', {
        store: id,
        key,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return failed;
}

/** What the recording deletion job is given: IDs and the object's key only. */
export interface RecordingDeletion {
  orgId: string;
  callId: string;
  key: string;
}

/** Queues a recording's deletion in the call's transaction; passed in so the route and tests choose the sender. */
export type QueueRecordingDeletion = (tx: OrgTransaction, data: RecordingDeletion) => Promise<void>;

/** A store failed to delete a deleted call's recording: the job throws it, so pg-boss tries again. */
export class RecordingDeletionError extends Error {
  override readonly name = 'RecordingDeletionError';
}

/**
 * Deletes a deleted call's recording in every store (`calls.delete_recording`). Throws while any store
 * fails, so the job runs again; a store that no longer has the object counts as deleted.
 */
export async function deleteRecording(s: Services, data: RecordingDeletion): Promise<void> {
  const failed = await deleteEverywhere(s, data.key);
  if (failed.length > 0) {
    throw new RecordingDeletionError(`the recording of deleted call ${data.callId} is still in ${failed.join(', ')}`);
  }
}

/**
 * Deletes a call for good (10.4; 12 "immediately for calls"): the row, with its children, and in the
 * same transaction the job that deletes its recording in every store, so the job exists only once the
 * row is gone. A call still in progress is refused with 409 (QUESTIONS.md Q25).
 */
export async function deleteCall(s: Services, orgId: string, id: string, queue: QueueRecordingDeletion): Promise<void> {
  await withOrg(s.db, orgId, async (tx) => {
    const row = await requireCall(tx, id);
    if (row.ended_at === null && apiStatus(row) !== 'ended' && apiStatus(row) !== 'failed') {
      throw new DomainError('conflict', 'This call is still in progress. Delete it once it has ended.');
    }
    await orgDb(tx).deleteFrom('calls').where('id', '=', id).execute();
    if (row.recording_key !== null) await queue(tx, { orgId, callId: id, key: row.recording_key });
  });
}
