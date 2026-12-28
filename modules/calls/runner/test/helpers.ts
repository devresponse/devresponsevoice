// Test helpers: rows the runner's tables need (organizations, agents, calls), written as call setup
// and W1-API would, and a clean slate between tests. Every other domain is a contracts fake
// (AGENTS.md rule 3).

import type { AgentId, CallContext, CallId, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import { sql } from 'kysely';

/** Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md). */
export const CALLER = '+15145550101';
export const ORG_NUMBER = '+15145550150';

/** Writes the organization once, as the operator enables it. */
export async function ensureOrg(
  database: TestDatabaseHandle,
  orgId: OrgId,
  name = `Organization ${orgId}`,
): Promise<void> {
  await database.ready();
  await withPlatform(database.db, (tx) =>
    platformDb(tx)
      .insertInto('orgs')
      .values({ id: orgId, name, timezone: 'America/Toronto', locale: 'en-CA' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/**
 * Writes the agent for the transaction's organization; false when the ID is another organization's,
 * so a call can't name it.
 */
export async function ensureAgent(tx: OrgTransaction, agentId: AgentId): Promise<boolean> {
  await orgDb(tx)
    .insertInto('agents')
    .values({ id: agentId, org_id: tx.orgId, name: 'Front desk', languages: ['en-CA'] })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  const mine = await orgDb(tx).selectFrom('agents').select('id').where('id', '=', agentId).executeTakeFirst();
  return mine !== undefined;
}

export interface CallFields {
  agentId?: AgentId;
  direction?: 'inbound' | 'outbound';
  engine?: string;
  engineCallId?: string | null;
  credentialId?: string | null;
  credentialVersion?: number | null;
  status?: string;
  answeredAt?: Date | null;
  taskId?: string | null;
}

/** Writes a call row as call setup does once the engine answered (briefs QUESTIONS.md Q21). */
export async function insertCall(tx: OrgTransaction, callId: CallId, fields: CallFields = {}): Promise<boolean> {
  const agentId = fields.agentId ?? `agt_${tx.orgId}`;
  if (!(await ensureAgent(tx, agentId))) return false;
  const direction = fields.direction ?? 'inbound';
  await orgDb(tx)
    .insertInto('calls')
    .values({
      id: callId,
      org_id: tx.orgId,
      agent_id: agentId,
      direction,
      from_number: direction === 'inbound' ? CALLER : ORG_NUMBER,
      to_number: direction === 'inbound' ? ORG_NUMBER : CALLER,
      engine: fields.engine ?? 'gpt-live',
      engine_call_id: fields.engineCallId ?? null,
      credential_id: fields.credentialId ?? null,
      credential_version: fields.credentialVersion ?? null,
      task_id: direction === 'outbound' ? (fields.taskId ?? 'task_1') : null,
      status: fields.status ?? 'in_progress',
      answered_at: fields.answeredAt === undefined ? new Date() : fields.answeredAt,
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute();
  return true;
}

/** Starts the call in a context, as the CallCommands suite's driver does (`startCall`). */
export async function startCall(database: TestDatabaseHandle, ctx: CallContext): Promise<void> {
  await ensureOrg(database, ctx.orgId);
  await withOrg(database.db, ctx.orgId, (tx) =>
    insertCall(tx, ctx.callId, { agentId: ctx.agentId, direction: ctx.direction, taskId: ctx.taskId ?? null }),
  );
}

/** A fresh call ID. */
export function callId(): CallId {
  return newId('call');
}

/** Deletes every call, its rows and every agent, for a fresh test. */
export async function clearCalls(database: TestDatabaseHandle): Promise<void> {
  await database.ready();
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await sql`delete from call_engine_events`.execute(db);
    await db.deleteFrom('call_commands').execute();
    await db.deleteFrom('call_state').execute();
    await db.deleteFrom('call_turns').execute();
    await db.deleteFrom('usage').execute();
    await db.deleteFrom('calls').execute();
    await db.deleteFrom('agents').execute();
  });
}
