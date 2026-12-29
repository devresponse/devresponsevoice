// Leases with epochs in `calls.state` (4.4; 9.3), as the calls module. One runner copy
// holds a call at a time. Taking a lease raises its epoch, and every write the runner makes for a call
// first checks that it still holds that epoch (`fence`), so a copy that wakes up after its lease was
// taken changes nothing. Lease times are the database's clock, the one every copy shares.

import type { CallId, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { scoped } from './tables.ts';

/** A lease the sweeper took. */
export interface ClaimedCall {
  orgId: OrgId;
  callId: CallId;
  epoch: number;
  /** The runner's state for the call, as the last holder left it (`calls.state.state`). */
  state: Record<string, unknown>;
}

/** The copy no longer holds the call: another took it, or the call was finished or deleted. */
export class LeaseLostError extends Error {
  readonly callId: CallId;
  constructor(callId: CallId) {
    super(`the lease on call ${callId} is no longer held`);
    this.name = 'LeaseLostError';
    this.callId = callId;
  }
}

/**
 * Takes up to `limit` calls with no holder, or whose lease lapsed, for `holder`: each gets a new
 * epoch and a lease of `leaseMs`. Copies sweeping at once never take the same call (SKIP LOCKED).
 */
export async function claimCalls(
  db: Kysely<VoiceDatabase>,
  holder: string,
  leaseMs: number,
  limit: number,
): Promise<ClaimedCall[]> {
  if (limit <= 0) return [];
  return withPlatform(db, async (tx) => {
    const { rows } = await scoped(tx, (trx) =>
      sql<{ org_id: string; call_id: string; epoch: string; state: Record<string, unknown> }>`
      update calls.state as s
         set holder = ${holder},
             epoch = s.epoch + 1,
             lease_until = now() + make_interval(secs => ${leaseMs / 1000})
       where s.call_id in (
         select call_id from calls.state
          where holder is null or lease_until is null or lease_until < now()
          order by lease_until nulls first, created_at
          limit ${limit}
          for update skip locked)
      returning s.org_id, s.call_id, s.epoch, s.state`.execute(trx),
    );
    return rows.map((row) => ({ orgId: row.org_id, callId: row.call_id, epoch: Number(row.epoch), state: row.state }));
  });
}

/**
 * Checks, in the organization's transaction, that `holder` still holds the call at `epoch`, renews
 * its lease and saves its state. Throws LeaseLostError otherwise, which rolls the transaction back,
 * so nothing a stale holder wrote in it stays. Every write for a call starts with it.
 */
export async function fence(
  tx: OrgTransaction,
  lease: { callId: CallId; holder: string; epoch: number },
  leaseMs: number,
  state: Record<string, unknown>,
): Promise<void> {
  const { rows } = await scoped(tx, (trx) =>
    sql<{ call_id: string }>`
    update calls.state
       set lease_until = now() + make_interval(secs => ${leaseMs / 1000}),
           state = ${JSON.stringify(state)}::jsonb
     where call_id = ${lease.callId} and holder = ${lease.holder} and epoch = ${lease.epoch}
    returning call_id`.execute(trx),
  );
  if (rows.length === 0) throw new LeaseLostError(lease.callId);
}

/**
 * Gives a lease back without finishing the call, so another copy takes it at its next sweep (a copy
 * that stops early, such as one that can't reach the call's engine credential).
 */
export async function releaseLease(
  tx: OrgTransaction,
  lease: { callId: CallId; holder: string; epoch: number },
): Promise<void> {
  await scoped(tx, (trx) =>
    sql`
    update calls.state set holder = null, lease_until = null
     where call_id = ${lease.callId} and holder = ${lease.holder} and epoch = ${lease.epoch}`.execute(trx),
  );
}
