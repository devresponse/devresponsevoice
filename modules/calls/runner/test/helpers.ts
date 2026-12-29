// Test helpers: rows the runner's tables need (organizations, agents, calls), written as call setup
// and W1-API would, and a clean slate between tests. Every other domain is a contracts fake
// (AGENTS.md rule 3).

import type { AgentId, CallContext, CallId, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import {
  type AllTables,
  inModule,
  type ModuleName,
  type ModuleTransaction,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';

/** Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md). */
export const CALLER = '+15145550101';
export const ORG_NUMBER = '+15145550150';

type Db = Kysely<unknown> | Kysely<AllTables>;

/** Runs `work` as `module` (calls by default) in one transaction of the organization: a test's own reads and writes. */
export function asOrg<T>(
  db: Db,
  orgId: OrgId,
  work: (trx: ModuleTransaction<ModuleName>) => Promise<T>,
  module: ModuleName = 'calls',
): Promise<T> {
  return withOrg(db, orgId, (tx) => inModule(tx, module, work));
}

/** Runs `work` as `module` (calls by default) in one platform transaction. */
export function asPlatform<T>(
  db: Db,
  work: (trx: ModuleTransaction<ModuleName>) => Promise<T>,
  module: ModuleName = 'calls',
): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, module, work));
}

/** Writes the organization once, as the operator enables it. */
export async function ensureOrg(
  database: TestDatabaseHandle,
  orgId: OrgId,
  name = `Organization ${orgId}`,
): Promise<void> {
  await database.ready();
  await asPlatform(
    database.db,
    (db) =>
      db
        .insertInto('core.orgs')
        .values({ id: orgId, name, timezone: 'America/Toronto', locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute(),
    'core',
  );
}

/**
 * Writes the agent for the transaction's organization; false when the ID is another organization's,
 * so a call can't name it.
 */
export async function ensureAgent(tx: OrgTransaction, agentId: AgentId): Promise<boolean> {
  return inModule(tx, 'core', async (db) => {
    await db
      .insertInto('core.agents')
      .values({ id: agentId, org_id: tx.orgId, name: 'Front desk', languages: ['en-CA'] })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
    const mine = await db.selectFrom('core.agents').select('id').where('id', '=', agentId).executeTakeFirst();
    return mine !== undefined;
  });
}

/** Changes the organization's agent as W1-API would (core.agents). */
export function updateAgent(
  db: Db,
  orgId: OrgId,
  agentId: AgentId,
  fields: { greeting?: string | null; transfer_targets?: string },
): Promise<unknown> {
  return asOrg(
    db,
    orgId,
    (trx) => trx.updateTable('core.agents').set(fields).where('id', '=', agentId).execute(),
    'core',
  );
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

/** The task an outbound test call belongs to, as the dialer writes it (calls.calls needs one). */
export async function ensureTask(tx: OrgTransaction, taskId: string): Promise<void> {
  const contactId = `con_${tx.orgId}`;
  await inModule(tx, 'core', (db) =>
    db
      .insertInto('core.contacts')
      .values({ id: contactId, org_id: tx.orgId, display_name: 'Sam' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
  await inModule(tx, 'calls', (db) =>
    db
      .insertInto('calls.tasks')
      .values({
        id: taskId,
        org_id: tx.orgId,
        contact_id: contactId,
        phone: CALLER,
        purpose: 'appointment_reminder',
        goal: 'Remind the caller of the appointment.',
        not_before: new Date('2026-12-01T00:00:00Z'),
        status: 'in_progress',
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/** Writes a call row as call setup does once the engine answered (briefs QUESTIONS.md Q21). */
export async function insertCall(tx: OrgTransaction, callId: CallId, fields: CallFields = {}): Promise<boolean> {
  const agentId = fields.agentId ?? `agt_${tx.orgId}`;
  if (!(await ensureAgent(tx, agentId))) return false;
  const direction = fields.direction ?? 'inbound';
  const taskId = direction === 'outbound' ? (fields.taskId ?? 'task_1') : null;
  if (taskId !== null) await ensureTask(tx, taskId);
  await inModule(tx, 'calls', (db) =>
    db
      .insertInto('calls.calls')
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
        task_id: taskId,
        status: fields.status ?? 'in_progress',
        answered_at: fields.answeredAt === undefined ? new Date() : fields.answeredAt,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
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

/** Deletes every call, its rows, its usage and every agent, for a fresh test. */
export async function clearCalls(database: TestDatabaseHandle): Promise<void> {
  await database.ready();
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'calls', async (db) => {
      await db.deleteFrom('calls.engine_events').execute();
      await db.deleteFrom('calls.commands').execute();
      await db.deleteFrom('calls.state').execute();
      await db.deleteFrom('calls.turns').execute();
      await db.deleteFrom('calls.calls').execute();
      await db.deleteFrom('calls.tasks').execute();
    });
    await inModule(tx, 'billing', (db) => db.deleteFrom('billing.usage').execute());
    await inModule(tx, 'core', async (db) => {
      await db.deleteFrom('core.contacts').execute();
      await db.deleteFrom('core.agents').execute();
    });
  });
}
