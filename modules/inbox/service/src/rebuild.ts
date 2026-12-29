// Rebuilding the inbox's summaries (runbook.md "Rebuilding"). The inbox's items are built from events
// and stay; what a rebuild recomputes is what the inbox derives from them: each conversation's summary
// (counts, times, channels, preview, needs_action), the routing rows left with no item, and the
// conversations left with nothing. It reads no other module's tables: replaying a channel's records
// is that module's to offer (an event it emits again), not the inbox's to read.
// The run is kept in inbox.rebuilds (platform table): `running`, then `done` with counts, or `failed`.

import {
  inModule,
  inModulePlatform,
  type ModuleTransaction,
  type VoiceDatabase,
  withPlatform,
} from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { inboxId } from './scope.ts';

export interface RebuildCounts {
  conversations: number;
  removed_threads: number;
  removed_conversations: number;
}

/** Conversations refreshed per transaction. */
export const REBUILD_BATCH = 200;

async function startRun(db: Kysely<VoiceDatabase>, orgId: string | null, now: Date): Promise<string> {
  const id = inboxId('rebuild', now.getTime());
  await withPlatform(db, (tx) =>
    inModulePlatform(tx, 'inbox', (trx) =>
      trx
        .insertInto('inbox.rebuilds')
        .values({ id, org_id: orgId, status: 'running', modules: ['inbox'], started_at: now })
        .execute(),
    ),
  );
  return id;
}

async function finishRun(
  db: Kysely<VoiceDatabase>,
  id: string,
  status: 'done' | 'failed',
  detail: Record<string, unknown>,
): Promise<void> {
  await withPlatform(db, (tx) =>
    inModulePlatform(tx, 'inbox', (trx) =>
      trx
        .updateTable('inbox.rebuilds')
        .set({ status, finished_at: sql`now()`, detail: JSON.stringify(detail) })
        .where('id', '=', id)
        .execute(),
    ),
  );
}

/** One batch: refreshes the conversations after `after` and drops what is left empty. */
async function rebuildBatch(
  trx: ModuleTransaction<'inbox'>,
  orgId: string | null,
  after: { org: string; id: string } | null,
  counts: RebuildCounts,
): Promise<{ org: string; id: string } | null> {
  let query = trx
    .selectFrom('inbox.conversations')
    .select(['org_id', 'id'])
    .orderBy('org_id')
    .orderBy('id')
    .limit(REBUILD_BATCH);
  if (orgId !== null) query = query.where('org_id', '=', orgId);
  if (after !== null) {
    query = query.where((eb) =>
      eb.or([eb('org_id', '>', after.org), eb.and([eb('org_id', '=', after.org), eb('id', '>', after.id)])]),
    );
  }
  const rows = await query.execute();
  for (const row of rows) {
    await sql`select inbox.refresh_conversation(${row.org_id}, ${row.id})`.execute(trx);
  }
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const threads = await sql<{ n: number }>`
      with gone as (
        delete from inbox.source_threads st
        where st.conversation_id = any(${ids}::text[])
          and not exists (
            select 1 from inbox.items i
            where i.org_id = st.org_id and i.source_module = st.source_module and i.source_thread_id = st.source_thread_id
          )
        returning 1
      ) select count(*)::int as n from gone`.execute(trx);
    counts.removed_threads += threads.rows[0]?.n ?? 0;
    const conversations = await sql<{ n: number }>`
      with gone as (
        delete from inbox.conversations c
        where c.id = any(${ids}::text[])
          and not exists (select 1 from inbox.items i where i.org_id = c.org_id and i.conversation_id = c.id)
          and not exists (select 1 from inbox.source_threads st where st.org_id = c.org_id and st.conversation_id = c.id)
        returning 1
      ) select count(*)::int as n from gone`.execute(trx);
    counts.removed_conversations += conversations.rows[0]?.n ?? 0;
  }
  counts.conversations += rows.length;
  const last = rows.at(-1);
  return rows.length < REBUILD_BATCH || last === undefined ? null : { org: last.org_id, id: last.id };
}

/**
 * Recomputes the summaries of one organization's conversations, or every organization's when orgId is
 * null, as the inbox's platform role, in batches. Answers the run's ID and counts.
 */
export async function rebuildSummaries(
  db: Kysely<VoiceDatabase>,
  orgId: string | null,
  now: Date,
): Promise<{ id: string; counts: RebuildCounts }> {
  const id = await startRun(db, orgId, now);
  const counts: RebuildCounts = { conversations: 0, removed_threads: 0, removed_conversations: 0 };
  try {
    let after: { org: string; id: string } | null = null;
    do {
      const from: { org: string; id: string } | null = after;
      after = await withPlatform(db, (tx) => inModule(tx, 'inbox', (trx) => rebuildBatch(trx, orgId, from, counts)));
    } while (after !== null);
  } catch (error) {
    await finishRun(db, id, 'failed', { ...counts, error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
  await finishRun(db, id, 'done', { ...counts });
  return { id, counts };
}
