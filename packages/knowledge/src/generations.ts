// Index generations as document processing sees them (7.6 "Generations"; QUESTIONS.md Q8). A chunk
// belongs to a generation when `kb_vectors` has a row for it there; the row's embedding is null while
// the chunk is in that generation by keyword only, as generation n is during a re-embed into n+1.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { orgDb } from '@devresponse/voice-db';
import type { KnowledgeDatabase } from './tables.ts';

/** The adapter whose `kb_index_state` rows stand for Voice's own tables (7.6). */
export const POSTGRES_INDEX = 'postgres';

export interface LiveGeneration {
  generation: number;
  /** The embedder fingerprint whose vectors this generation holds. */
  fingerprint: string;
  status: 'building' | 'active';
}

/**
 * The organization's generations that are not retired, oldest first. An organization with none yet
 * starts at generation 1, active, holding vectors of `fingerprint`: the first document it processes
 * makes the row, in the transaction that saves its chunks.
 */
export async function liveGenerations(tx: OrgTransaction, fingerprint: string): Promise<LiveGeneration[]> {
  const db = orgDb<KnowledgeDatabase>(tx);
  const rows = await db
    .selectFrom('kb_index_state')
    .select(['generation', 'fingerprint', 'status'])
    .where('adapter', '=', POSTGRES_INDEX)
    .where('status', '!=', 'retired')
    .orderBy('generation')
    .execute();
  if (rows.length > 0) {
    return rows.map((row) => ({
      generation: row.generation,
      fingerprint: row.fingerprint,
      status: row.status as LiveGeneration['status'],
    }));
  }
  await db
    .insertInto('kb_index_state')
    .values({ org_id: tx.orgId, adapter: POSTGRES_INDEX, generation: 1, fingerprint, status: 'active' })
    .onConflict((conflict) => conflict.columns(['org_id', 'adapter', 'generation']).doNothing())
    .execute();
  return [{ generation: 1, fingerprint, status: 'active' }];
}
