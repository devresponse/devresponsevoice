// CallCommands (contracts src/domains/calls.ts; 9.1 "Transfer"; 10.3 transferCall and endCall;
// QUESTIONS.md Q148, Q149, Q237 there): the tools' side of `calls.commands`, as the calls module. The runner that holds the
// call carries the commands out, in the order written, once the agent stops speaking (runner.ts).

import {
  type BillingLimits,
  type CallCommandPayload,
  CallCommandPayloadSchema,
  type CallCommands,
  type CallContext,
  DomainError,
  type EndCallInput,
  type OrgTransaction,
  type ToolQueuedOutput,
  type TransferCallInput,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { z } from 'zod';
import { scoped } from './tables.ts';

/** A transfer target as `core.agents.transfer_targets` stores it (W1-API). */
const StoredTargetSchema = z.object({ name: z.string(), e164: z.string() });

/** The statuses of a command that isn't settled yet (contracts CallCommandStatus). */
export const UNDER_WAY_STATUSES = ['queued', 'running'] as const;

export interface CallCommandsOptions {
  /** Where transferCall asks whether one more transfer may be used (BillingLimits.checkUse; 14.3; BL-8). */
  limits: () => Pick<BillingLimits, 'checkUse'>;
}

export class PostgresCallCommands implements CallCommands {
  readonly #limits: () => Pick<BillingLimits, 'checkUse'>;

  constructor(options: CallCommandsOptions) {
    this.#limits = options.limits;
  }

  async transferCall(tx: OrgTransaction, ctx: CallContext, input: TransferCallInput): Promise<ToolQueuedOutput> {
    assertContextInTransaction(tx, ctx);
    const agent = await scoped(tx, (db) =>
      db.selectFrom('core.agents').select('transfer_targets').where('id', '=', ctx.agentId).executeTakeFirst(),
    );
    const wanted = targetKey(input.target);
    const targets = z.array(StoredTargetSchema).safeParse(agent?.transfer_targets ?? []);
    const target = (targets.success ? targets.data : []).find((candidate) => targetKey(candidate.name) === wanted);
    if (target === undefined) {
      throw new DomainError(
        'not_found',
        'There is no transfer target by that name. Use a name from your instructions, or offer to take a message.',
      );
    }
    // The call's row lock orders the tools' writes on one call, so two transfers asked at once can't
    // both be queued (Q148).
    await lockCall(tx, ctx);
    if (await underWay(tx, ctx, null)) {
      throw new DomainError(
        'conflict',
        'A transfer or the end of the call is already under way. Wait for it; if a transfer fails, offer to take a message.',
      );
    }
    const check = await this.#limits().checkUse(tx, { kind: 'transfer' });
    if (!check.allowed) {
      throw new DomainError(
        'unavailable',
        "Calls can't be transferred right now. Say so, and offer to take a message instead.",
      );
    }
    await write(tx, ctx, { kind: 'transfer', target: target.name.trim(), number: target.e164 });
    return { status: 'queued' };
  }

  async endCall(tx: OrgTransaction, ctx: CallContext, input: EndCallInput): Promise<ToolQueuedOutput> {
    assertContextInTransaction(tx, ctx);
    await lockCall(tx, ctx);
    if (!(await underWay(tx, ctx, 'end'))) await write(tx, ctx, { kind: 'end', reason: input.reason });
    return { status: 'queued' };
  }
}

/** Locks the call's row, when it has one; a command for a call the organization doesn't have can't be written (its foreign key). */
async function lockCall(tx: OrgTransaction, ctx: CallContext): Promise<void> {
  await scoped(tx, (db) =>
    db.selectFrom('calls.calls').select('id').where('id', '=', ctx.callId).forUpdate().executeTakeFirst(),
  );
}

/** Whether a command of this kind (any kind with null) is queued or running on the call. */
async function underWay(
  tx: OrgTransaction,
  ctx: CallContext,
  kind: CallCommandPayload['kind'] | null,
): Promise<boolean> {
  return scoped(tx, async (db) => {
    let query = db
      .selectFrom('calls.commands')
      .select('id')
      .where('call_id', '=', ctx.callId)
      .where('status', 'in', [...UNDER_WAY_STATUSES]);
    if (kind !== null) query = query.where('kind', '=', kind);
    return (await query.executeTakeFirst()) !== undefined;
  });
}

async function write(tx: OrgTransaction, ctx: CallContext, payload: CallCommandPayload): Promise<void> {
  const checked = CallCommandPayloadSchema.parse(payload);
  await scoped(tx, (db) =>
    db
      .insertInto('calls.commands')
      .values({
        id: newId('callCommand'),
        org_id: tx.orgId,
        call_id: ctx.callId,
        kind: checked.kind,
        payload: JSON.stringify(checked),
        status: 'queued',
      })
      .execute(),
  );
}

/** A target name compared ignoring case and surrounding spaces (10.3 transferCall). */
function targetKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** The call context and the transaction name one organization (contracts QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}
