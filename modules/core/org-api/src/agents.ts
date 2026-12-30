// Agents (design 8 `agents`; 10.4 "Agents"): how an organization's AI agent sounds and what it says.
// A recorded greeting is an `uploads` row of kind `greeting`, attached with `UploadService.attach` in
// the transaction that saves the agent with it, and released in the one that replaces or removes it or
// deletes the agent (contracts Q186, Q191). Saving the agent with the upload it already has calls
// neither. A recorded greeting needs a text too (Q201). The same transaction queues the conversion to
// the engines' clip formats (10.9 step 5; `greetings.convert` in jobs.ts). Deleting an agent that has
// calls only sets `deleted_at`, since `calls.calls` keeps referring to it: whether it has any is read in
// a nested `inModule(tx, 'calls', …)` (`agentHasCalls`; README.md "Other modules' tables").

import type { Services } from '@devresponse/voice-api-kit';
import { domain } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AnyTransaction, type CoreAgentsTable, inModule } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { core } from './db.ts';

/** A transfer target as `core.agents.transfer_targets` holds it. */
interface StoredTarget {
  name: string;
  e164: string;
}

/** A `core.agents` row as read: its JSON columns come back parsed. */
export type AgentRow = Omit<Selectable<CoreAgentsTable>, 'voices' | 'transfer_targets'> & {
  voices: Record<string, string>;
  transfer_targets: StoredTarget[];
};

/** An agent's fields as the API takes them (AgentCreateSchema). */
export interface AgentFields {
  name?: string | undefined;
  voices?: Record<string, string> | undefined;
  languages?: string[] | undefined;
  greeting?: { text?: string | null | undefined; upload_id?: string | null | undefined } | undefined;
  instructions?: string | null | undefined;
  transfer_targets?: Array<{ name: string; phone: string }> | undefined;
}

/**
 * The agents the tier has room for, the oldest first; null when it sets no limit. The others are
 * paused: the first agent answers for them (call setup, the chat), and none is deleted.
 */
export async function workingAgents(s: Services, tx: OrgTransaction): Promise<ReadonlySet<string> | null> {
  const limit = await domain(s, 'limits').limitOf(tx, 'agents');
  if (limit === null) return null;
  const rows = await core(tx, (db) =>
    db
      .selectFrom('core.agents')
      .select('id')
      .where('deleted_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .limit(limit)
      .execute(),
  );
  return new Set(rows.map((row) => row.id));
}

/** The agent as the API shows it (AgentSchema). */
export function agentJson(row: AgentRow, working: ReadonlySet<string> | null) {
  return {
    id: row.id,
    name: row.name,
    voices: row.voices,
    languages: row.languages,
    greeting: { text: row.greeting, upload_id: row.greeting_upload_id },
    instructions: row.extra_instructions,
    transfer_targets: row.transfer_targets.map((target) => ({ name: target.name, phone: target.e164 })),
    paused: working !== null && !working.has(row.id),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function notFound(): DomainError {
  return new DomainError('not_found', 'No agent with that ID in this organization.');
}

/**
 * Queues a greeting's conversion in the agent's transaction, so the job exists only if that transaction
 * commits; passed in so the route and tests choose the sender.
 */
export type QueueGreeting = (
  tx: OrgTransaction,
  input: { orgId: string; agentId: string; uploadId: string },
) => Promise<void>;

/**
 * Applies a new greeting upload in the transaction: releases the one it replaces, attaches the new one
 * (unless it is the one the agent already has), and queues its conversion.
 */
async function swapGreeting(
  s: Services,
  tx: OrgTransaction,
  agentId: string,
  before: string | null,
  after: string | null,
  queue: QueueGreeting,
): Promise<void> {
  if (before === after) return;
  const uploads = domain(s, 'uploads');
  if (after !== null) await uploads.attach(tx, after, 'greeting');
  if (before !== null) await uploads.release(tx, before, 'greeting');
  // The job is sent in the agent's transaction, as the core module (packages/jobs: a send in a
  // transaction runs inside the sending module's inModule).
  if (after !== null) await core(tx, () => queue(tx, { orgId: tx.orgId, agentId, uploadId: after }));
}

/** Whether any call names the agent: a nested read of `calls.calls`, as the calls module. */
export async function agentHasCalls(tx: AnyTransaction, agentId: string): Promise<boolean> {
  const call = await inModule(tx, 'calls', (db) =>
    db.selectFrom('calls.calls').select('id').where('agent_id', '=', agentId).limit(1).executeTakeFirst(),
  );
  return call !== undefined;
}

function checkGreeting(text: string | null, uploadId: string | null): void {
  // Q201: an engine that plays no clips speaks the text, so a recording needs one too.
  if (uploadId !== null && (text === null || text.trim() === '')) {
    throw new DomainError(
      'invalid_input',
      'A recorded greeting needs its text as well: engines that play no recordings speak it.',
    );
  }
}

export async function listAgents(
  tx: OrgTransaction,
  options: { limit: number; after?: string },
): Promise<{ items: AgentRow[]; nextAfter: string | null }> {
  const rows = (await core(tx, (db) => {
    let query = db
      .selectFrom('core.agents')
      .selectAll()
      .where('deleted_at', 'is', null)
      .orderBy('id')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '>', options.after);
    return query.execute();
  })) as unknown as AgentRow[];
  const items = rows.slice(0, options.limit);
  return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

async function countAgents(tx: OrgTransaction): Promise<number> {
  const row = await core(tx, (db) =>
    db
      .selectFrom('core.agents')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow(),
  );
  return Number(row.n);
}

/** A live agent, or `not_found`. `lock` reads it FOR UPDATE, for a change that compares it first (If-Match). */
export async function getAgent(tx: OrgTransaction, id: string, lock = false): Promise<AgentRow> {
  const row = await core(tx, (db) => {
    const query = db.selectFrom('core.agents').selectAll().where('id', '=', id).where('deleted_at', 'is', null);
    return (lock ? query.forUpdate() : query).executeTakeFirst();
  });
  if (row === undefined) throw notFound();
  return row as unknown as AgentRow;
}

export async function createAgent(
  s: Services,
  tx: OrgTransaction,
  fields: AgentFields & { name: string; languages: string[] },
  queue: QueueGreeting,
): Promise<AgentRow> {
  const text = fields.greeting?.text ?? null;
  const uploadId = fields.greeting?.upload_id ?? null;
  checkGreeting(text, uploadId);
  // Locks the organization, so two agents made at once count one after the other.
  await core(tx, (db) => sql`select 1 from core.orgs where id = ${tx.orgId} for no key update`.execute(db));
  await domain(s, 'limits').requireRoom(tx, 'agents', (await countAgents(tx)) + 1);
  const id = newId('agent', s.now().getTime());
  const row = await core(tx, (db) =>
    db
      .insertInto('core.agents')
      .values({
        id,
        org_id: tx.orgId,
        name: fields.name,
        voices: JSON.stringify(fields.voices ?? {}),
        languages: fields.languages,
        greeting: text,
        greeting_upload_id: uploadId,
        extra_instructions: fields.instructions ?? null,
        transfer_targets: JSON.stringify((fields.transfer_targets ?? []).map((t) => ({ name: t.name, e164: t.phone }))),
      })
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
  await swapGreeting(s, tx, id, null, uploadId, queue);
  return row as unknown as AgentRow;
}

export async function updateAgent(
  s: Services,
  tx: OrgTransaction,
  current: AgentRow,
  fields: AgentFields,
  queue: QueueGreeting,
): Promise<AgentRow> {
  const text = fields.greeting?.text === undefined ? current.greeting : fields.greeting.text;
  const uploadId = fields.greeting?.upload_id === undefined ? current.greeting_upload_id : fields.greeting.upload_id;
  checkGreeting(text, uploadId);
  const changes: Record<string, unknown> = {};
  if (fields.name !== undefined) changes.name = fields.name;
  if (fields.voices !== undefined) changes.voices = JSON.stringify(fields.voices);
  if (fields.languages !== undefined) changes.languages = fields.languages;
  if (fields.instructions !== undefined) changes.extra_instructions = fields.instructions;
  if (fields.transfer_targets !== undefined) {
    changes.transfer_targets = JSON.stringify(fields.transfer_targets.map((t) => ({ name: t.name, e164: t.phone })));
  }
  if (text !== current.greeting) changes.greeting = text;
  if (uploadId !== current.greeting_upload_id) changes.greeting_upload_id = uploadId;
  await swapGreeting(s, tx, current.id, current.greeting_upload_id, uploadId, queue);
  if (Object.keys(changes).length === 0) return current;
  return (await core(tx, (db) =>
    db.updateTable('core.agents').set(changes).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow(),
  )) as unknown as AgentRow;
}

/**
 * Deletes the agent: its greeting upload is released, its numbers are left without an agent
 * (QUESTIONS.md Q13), and an agent with calls is only marked deleted.
 */
export async function deleteAgent(s: Services, tx: OrgTransaction, current: AgentRow): Promise<void> {
  if (current.greeting_upload_id !== null)
    await domain(s, 'uploads').release(tx, current.greeting_upload_id, 'greeting');
  await core(tx, (db) =>
    db.updateTable('core.phone_numbers').set({ agent_id: null }).where('agent_id', '=', current.id).execute(),
  );
  if (!(await agentHasCalls(tx, current.id))) {
    await core(tx, (db) => db.deleteFrom('core.agents').where('id', '=', current.id).execute());
    return;
  }
  await core(tx, (db) =>
    db
      .updateTable('core.agents')
      .set({ deleted_at: s.now(), greeting_upload_id: null })
      .where('id', '=', current.id)
      .execute(),
  );
}
