// The finish (9.1 step 8; IN-8; contracts Q259, Q261): one transaction records the call's end, its
// outcome and billed seconds, raises `call.ended`, fails every command left, has the billing module
// settle the call (its usage rows and the credits it cost, BillingLimits.countCall), sends the recording
// and summary jobs, and drops the call's lease and webhook events. Setting `ended_at` revokes the call's token (Q259).

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { CallId } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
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
      vendor: call.engine,
      paidBy: paidBy(call.credentialId),
      answered: call.answeredAtMs !== null,
      rejected: false,
      billedSeconds: billed,
      transfersConnected: state.transfersConnected,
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
