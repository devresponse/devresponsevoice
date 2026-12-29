// The finish (9.1 step 8; IN-8; contracts Q259, Q261): one transaction records the call's end, its
// outcome and billed seconds, raises `call.ended`, fails every command left, counts the call, writes
// its usage (one billing.usage row per kind, as the billing module), sends the recording and summary
// jobs, and drops the call's lease and webhook events. Setting `ended_at` revokes the call's token (Q259).

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { CallId, OrgTransaction } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import { recordingJob, summaryJob } from './jobs.ts';
import { fence } from './leases.ts';
import type { CallRunState } from './state.ts';
import { type CallsTransaction, scoped } from './tables.ts';
import { paidBy } from './util.ts';

export interface FinishInput {
  services: Services;
  lease: { orgId: string; callId: CallId; holder?: string; epoch: number };
  leaseMs: number;
  state: CallRunState;
  call: {
    id: CallId;
    agentId: string;
    direction: 'inbound' | 'outbound';
    taskId: string | null;
    engine: string;
    credentialId: string | null;
    answeredAtMs: number | null;
  };
  /** The end command the hang-up carried out, settled `done`; every other one left is `failed`. */
  endCommandId: string | null;
}

/**
 * Connected time rounded up (8 `calls.billed_seconds`; 14.4): the engine's latest usage reading, or
 * the time since the answer when the engine gave none (QUESTIONS.md Q11). 0 for a call never answered.
 */
export function billedSeconds(state: CallRunState, answeredAtMs: number | null, endedAtMs: number): number {
  if (answeredAtMs === null) return 0;
  if (state.connectedSeconds > 0) return state.connectedSeconds;
  return Math.max(0, Math.ceil((endedAtMs - answeredAtMs) / 1000));
}

export async function finishCall(input: FinishInput & { lease: { holder: string } }): Promise<void> {
  const { services, call, state } = input;
  const endedAt = services.now();
  const outcome = state.outcome ?? 'completed';
  const billed = billedSeconds(state, call.answeredAtMs, endedAt.getTime());
  await withOrg(services.db, input.lease.orgId, async (tx) => {
    await fence(tx, input.lease, input.leaseMs, state as unknown as Record<string, unknown>);
    await scoped(tx, async (db) => {
      await db
        .updateTable('calls.calls')
        .set({ ended_at: endedAt, status: 'ended', outcome, billed_seconds: billed })
        .where('id', '=', call.id)
        .execute();
      await settleCommands(db, call.id, input.endCommandId, endedAt);
      await domain(services, 'events').emit(tx, {
        type: 'call.ended',
        data: {
          call_id: call.id,
          agent_id: call.agentId,
          direction: call.direction,
          task_id: call.taskId,
          outcome,
          billed_seconds: billed,
        },
      });
    });
    await domain(services, 'limits').countCall(tx, {
      callId: call.id,
      direction: call.direction,
      paidBy: paidBy(call.credentialId),
      answered: call.answeredAtMs !== null,
      rejected: false,
      billedSeconds: billed,
      transfersConnected: state.transfersConnected,
    });
    await recordCallUsage(tx, {
      callId: call.id,
      direction: call.direction,
      vendor: call.engine,
      paidBy: paidBy(call.credentialId),
      billedSeconds: billed,
      transfersConnected: state.transfersConnected,
      at: endedAt,
    });
    await scoped(tx, async (db) => {
      // Jobs carry IDs only (packages/jobs README).
      const data = { orgId: input.lease.orgId, callId: call.id };
      if (call.answeredAtMs !== null) {
        await services.jobs.send(recordingJob, { ...data, round: 0 }, { tx });
        await services.jobs.send(summaryJob, data, { tx });
      }
      await db.deleteFrom('calls.engine_events').where('call_id', '=', call.id).execute();
      await db.deleteFrom('calls.state').where('call_id', '=', call.id).execute();
    });
  });
}

/** The call's usage as the finish writes it. */
export interface CallUsage {
  callId: CallId;
  direction: 'inbound' | 'outbound';
  /** The engine that carried the call (billing.usage.vendor). */
  vendor: string;
  paidBy: 'deployment' | 'org';
  billedSeconds: number;
  transfersConnected: number;
  at: Date;
}

/**
 * Writes the call's usage into billing.usage, as the billing module (a cross-module write the calls
 * module makes in a nested `inModule(tx, 'billing')`): one row per kind, source_module 'calls' and
 * source_id the call's ID, so each kind is counted once per call (14.4). The seconds are the call's
 * billed seconds, in or out by its direction; the transfers, those that connected. A kind with nothing
 * to count writes no row. Written again (a retried finish), it changes nothing.
 */
export async function recordCallUsage(tx: OrgTransaction, usage: CallUsage): Promise<void> {
  const rows = [
    {
      kind: usage.direction === 'inbound' ? 'voice_in_seconds' : 'voice_out_seconds',
      quantity: usage.billedSeconds,
    },
    { kind: 'transfers', quantity: usage.transfersConnected },
  ].filter((row) => row.quantity > 0);
  if (rows.length === 0) return;
  await inModule(tx, 'billing', (db) =>
    db
      .insertInto('billing.usage')
      .values(
        rows.map((row) => ({
          org_id: tx.orgId,
          kind: row.kind,
          quantity: String(row.quantity),
          source_module: 'calls',
          source_id: usage.callId,
          vendor: usage.vendor,
          paid_by: usage.paidBy,
          at: usage.at,
        })),
      )
      .onConflict((oc) => oc.columns(['org_id', 'source_module', 'source_id', 'kind']).doNothing())
      .execute(),
  );
}

/** The end command carried out is `done`; every other command left is `failed` (contracts CallCommandStatus). */
async function settleCommands(
  db: CallsTransaction,
  callId: CallId,
  endCommandId: string | null,
  at: Date,
): Promise<void> {
  if (endCommandId !== null) {
    await db
      .updateTable('calls.commands')
      .set({ status: 'done', handled_at: at })
      .where('id', '=', endCommandId)
      .execute();
  }
  await db
    .updateTable('calls.commands')
    .set({ status: 'failed', handled_at: at })
    .where('call_id', '=', callId)
    .where('status', 'in', ['queued', 'running'])
    .execute();
}
