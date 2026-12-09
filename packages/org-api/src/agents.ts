// Agents (design 8 `agents`; 10.4 "Agents"): how an organization's AI agent sounds and what it says.
// A recorded greeting is an `uploads` row of kind `greeting`, attached with `UploadService.attach` in
// the transaction that saves the agent with it, and released in the one that replaces or removes it or
// deletes the agent (contracts Q186, Q191). Saving the agent with the upload it already has calls
// neither. A recorded greeting needs a text too (Q201). The same transaction queues the conversion to
// the engines' clip formats (10.9 step 5; `greetings.convert` in jobs.ts). Deleting an agent that has
// calls only sets `deleted_at`, since `calls` keeps referring to it.

import type { Services } from '@devresponse/voice-api-kit';
import { domain } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AgentsTable, orgDb } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';

/**
 * An `agents` row as read. Kysely leaves a `Generated` JSON column's select type wrapped, so the two
 * JSON columns are spelled out as the driver returns them, parsed.
 */
export type AgentRow = Omit<Selectable<AgentsTable>, 'voices' | 'transfer_targets'> & {
  voices: Record<string, string>;
  transfer_targets: Array<{ name: string; e164: string }>;
};

/** A JSON column's value as written: the JSON text (Kysely's `JSONColumnType` insert and update type). */
function json(value: unknown): never {
  return JSON.stringify(value) as never;
}

/** An agent's fields as the API takes them (AgentCreateSchema). */
export interface AgentFields {
  name?: string | undefined;
  voices?: Record<string, string> | undefined;
  languages?: string[] | undefined;
  greeting?: { text?: string | null | undefined; upload_id?: string | null | undefined } | undefined;
  instructions?: string | null | undefined;
  transfer_targets?: Array<{ name: string; phone: string }> | undefined;
}

/** The agent as the API shows it (AgentSchema). */
export function agentJson(row: AgentRow) {
  return {
    id: row.id,
    name: row.name,
    voices: row.voices,
    languages: row.languages,
    greeting: { text: row.greeting, upload_id: row.greeting_upload_id },
    instructions: row.extra_instructions,
    transfer_targets: row.transfer_targets.map((target) => ({ name: target.name, phone: target.e164 })),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function notFound(): DomainError {
  return new DomainError('not_found', 'No agent with that ID in this organization.');
}

/** Queues a greeting's conversion; passed in so the route and tests choose the sender. */
export type QueueGreeting = (input: { orgId: string; agentId: string; uploadId: string }) => Promise<void>;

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
  if (after !== null) await queue({ orgId: tx.orgId, agentId, uploadId: after });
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
  let query = orgDb(tx)
    .selectFrom('agents')
    .selectAll()
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .limit(options.limit + 1);
  if (options.after !== undefined) query = query.where('id', '>', options.after);
  const rows = (await query.execute()) as unknown as AgentRow[];
  const items = rows.slice(0, options.limit);
  return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
}

export async function getAgent(tx: OrgTransaction, id: string): Promise<AgentRow> {
  const row = (await orgDb(tx)
    .selectFrom('agents')
    .selectAll()
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()) as unknown as AgentRow | undefined;
  if (row === undefined) throw notFound();
  return row;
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
  const id = newId('agent', s.now().getTime());
  const row = (await orgDb(tx)
    .insertInto('agents')
    .values({
      id,
      org_id: tx.orgId,
      name: fields.name,
      voices: json(fields.voices ?? {}),
      languages: fields.languages,
      greeting: text,
      greeting_upload_id: uploadId,
      extra_instructions: fields.instructions ?? null,
      transfer_targets: json((fields.transfer_targets ?? []).map((t) => ({ name: t.name, e164: t.phone }))),
    })
    .returningAll()
    .executeTakeFirstOrThrow()) as unknown as AgentRow;
  await swapGreeting(s, tx, id, null, uploadId, queue);
  return row;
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
  if (fields.voices !== undefined) changes.voices = json(fields.voices);
  if (fields.languages !== undefined) changes.languages = fields.languages;
  if (fields.instructions !== undefined) changes.extra_instructions = fields.instructions;
  if (fields.transfer_targets !== undefined) {
    changes.transfer_targets = JSON.stringify(fields.transfer_targets.map((t) => ({ name: t.name, e164: t.phone })));
  }
  if (text !== current.greeting) changes.greeting = text;
  if (uploadId !== current.greeting_upload_id) changes.greeting_upload_id = uploadId;
  await swapGreeting(s, tx, current.id, current.greeting_upload_id, uploadId, queue);
  if (Object.keys(changes).length === 0) return current;
  return (await orgDb(tx)
    .updateTable('agents')
    .set(changes)
    .where('id', '=', current.id)
    .returningAll()
    .executeTakeFirstOrThrow()) as unknown as AgentRow;
}

/**
 * Deletes the agent: its greeting upload is released, its numbers are left without an agent
 * (QUESTIONS.md Q13), and an agent with calls is only marked deleted.
 */
export async function deleteAgent(s: Services, tx: OrgTransaction, current: AgentRow): Promise<void> {
  const db = orgDb(tx);
  if (current.greeting_upload_id !== null)
    await domain(s, 'uploads').release(tx, current.greeting_upload_id, 'greeting');
  await db.updateTable('phone_numbers').set({ agent_id: null }).where('agent_id', '=', current.id).execute();
  const call = await db.selectFrom('calls').select('id').where('agent_id', '=', current.id).limit(1).executeTakeFirst();
  if (call === undefined) {
    await db.deleteFrom('agents').where('id', '=', current.id).execute();
    return;
  }
  await db
    .updateTable('agents')
    .set({ deleted_at: s.now(), greeting_upload_id: null })
    .where('id', '=', current.id)
    .execute();
}
