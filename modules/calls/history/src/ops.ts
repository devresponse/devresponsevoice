// The operator's calls (design 10.4 "Operator endpoints"; briefs QUESTIONS.md Q12): the list across
// organizations, read with `withPlatform` as the calls module, and the hang-up, which runs in the
// call's own organization transaction through W1-RUN's CallCommands, as the agent's endCall does, so
// the runner settles the call as it settles any other.
//
// The hang-up also hands the call over (CallHandoff, in the same transaction; review item 11): the
// runbook's cases are calls no runner follows (call setup's handoff_failed, a call given back), and an
// end command nobody reads would leave the call live for good. A call a runner already holds keeps its
// row and holder (handOff writes nothing then); one with no row gets one, so a runner takes it, reads
// the end command and hangs up at the engine, or finishes the record when it can't reach the engine.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type CallContext, DomainError, E164Schema } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { CallRow } from './calls.ts';
import { calls } from './db.ts';

/** The CallContext of a live call, built from its row (briefs Q12). */
function callContext(s: Services, row: CallRow): CallContext {
  const base = { orgId: row.org_id, agentId: row.agent_id, callId: row.id };
  if (row.direction === 'outbound') {
    if (row.task_id === null)
      throw new DomainError('conflict', 'This outbound call has no task, so it cannot be ended here.');
    return { ...base, direction: 'outbound', taskId: row.task_id, phone: E164Schema.parse(row.to_number) };
  }
  const engine = s.adapters.adapter('voice.inbound', row.engine);
  return {
    ...base,
    direction: 'inbound',
    taskId: null,
    phone: E164Schema.nullable().parse(row.from_number),
    keypad: engine?.can.keypadEvents ?? false,
  };
}

/** Queues an `end` for a live call, as the operator (briefs Q12), and hands the call to the runners. */
export async function hangUp(s: Services, id: string, reason: string): Promise<void> {
  const row = await withPlatform(s.db, (tx) =>
    calls(tx, (db) => db.selectFrom('calls.calls').selectAll().where('id', '=', id).executeTakeFirst()),
  );
  if (row === undefined) throw new DomainError('not_found', 'No call with that ID.');
  if (row.ended_at !== null) throw new DomainError('conflict', 'This call has already ended.');
  const commands = domain(s, 'calls');
  const ctx = callContext(s, row);
  await withOrg(s.db, row.org_id, async (tx) => {
    await commands.endCall(tx, ctx, { reason: `Ended by DevResponse staff: ${reason}`.slice(0, 200) });
    await domain(s, 'handoff').handOff(tx, row.id);
  });
  s.logger.info('call ended by the operator', { call: row.id, org: row.org_id });
}
