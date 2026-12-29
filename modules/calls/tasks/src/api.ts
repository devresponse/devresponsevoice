// The call-task endpoints' reads (design 10.4 "Call tasks"; api-kit catalog `CallTaskSchema`): a task
// as the API answers it, one task, and the list, newest first, filtered by status and campaign, with
// cursor paging.

import {
  type CallTaskId,
  type CallTaskReason,
  type CallTaskStatus,
  type CallTaskSubject,
  DomainError,
  type OrgTransaction,
  type OutboundPurpose,
  type TaskOutcome,
} from '@devresponse/voice-contracts';
import { inModule } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { toTask } from './service.ts';
import type { CallTasksTable } from './tables.ts';

type TaskRow = Selectable<CallTasksTable>;

/** A task as the API answers it (CallTaskSchema). */
export interface CallTaskJson {
  id: string;
  contact_id: string;
  phone: string;
  purpose: OutboundPurpose;
  goal: string;
  subject: CallTaskSubject | null;
  campaign_id: string | null;
  status: CallTaskStatus;
  not_before: string;
  not_after: string | null;
  allow_transfer: boolean;
  attempts: number;
  next_attempt_at: string | null;
  last_reason: CallTaskReason | null;
  outcome: TaskOutcome | null;
  created_at: string;
  updated_at: string;
}

export function taskJson(row: TaskRow): CallTaskJson {
  const task = toTask(row);
  return {
    id: task.id,
    contact_id: task.contactId,
    phone: task.phone,
    purpose: task.purpose,
    goal: task.goal,
    subject: task.subject,
    campaign_id: task.campaignId,
    status: task.status,
    not_before: task.notBefore.toISOString(),
    not_after: task.notAfter?.toISOString() ?? null,
    allow_transfer: task.allowTransfer,
    attempts: task.attempts,
    next_attempt_at: task.nextAttemptAt?.toISOString() ?? null,
    last_reason: task.lastReason,
    outcome: task.outcome,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** The task as the API answers it; `not_found` when it doesn't exist or is another organization's. */
export async function requireTaskJson(tx: OrgTransaction, id: CallTaskId): Promise<CallTaskJson> {
  const row = await inModule(tx, 'calls', (trx) =>
    trx.selectFrom('calls.tasks').selectAll().where('id', '=', id).executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'There is no such call task.');
  return taskJson(row);
}

/** Where a page ended: the last task's `created_at`, to the microsecond, and its ID. */
export interface TaskPosition {
  createdAt: string;
  id: string;
}

/** The position a cursor carries: an ISO time in UTC to the microsecond, and an ID. */
const POSITION_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function isTaskPosition(createdAt: unknown, id: unknown): boolean {
  if (typeof createdAt !== 'string' || !POSITION_PATTERN.test(createdAt)) return false;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
  return !Number.isNaN(new Date(`${createdAt.slice(0, 23)}Z`).getTime());
}

/** A page of the organization's tasks, newest first (10.4 `GET /v1/call-tasks`). */
export async function listTasks(
  tx: OrgTransaction,
  query: { status?: CallTaskStatus; campaignId?: string; limit: number; after?: TaskPosition },
): Promise<{ items: CallTaskJson[]; next: TaskPosition | null }> {
  const rows = await inModule(tx, 'calls', (trx) => {
    let select = trx
      .selectFrom('calls.tasks')
      .selectAll()
      .select(sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'))
      .where('org_id', '=', tx.orgId);
    if (query.status !== undefined) select = select.where('status', '=', query.status);
    if (query.campaignId !== undefined) select = select.where('campaign_id', '=', query.campaignId);
    const after = query.after;
    if (after !== undefined) {
      select = select.where((eb) =>
        eb.or([
          eb('created_at', '<', sql<Date>`${after.createdAt}::timestamptz`),
          eb.and([eb('created_at', '=', sql<Date>`${after.createdAt}::timestamptz`), eb('id', '<', after.id)]),
        ]),
      );
    }
    return select
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1)
      .execute();
  });
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(taskJson),
    next: rows.length > query.limit && last !== undefined ? { createdAt: last.position, id: last.id } : null,
  };
}
