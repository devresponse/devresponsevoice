// What the organization purge asks of knowledge (contracts KnowledgePurge, Q257; 7.7 "Organization
// purge"). W1-API's purge deletes the rows and objects; this drops the organization's spaces in
// external search indexes, which only `knowledge.index_state` lists, and does the upkeep after the rows go.

import type {
  AdapterLookup,
  DeletionStoreRecord,
  IndexSpace,
  KnowledgePurge,
  OrgId,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { kdb, withKnowledge } from './db.ts';
import { POSTGRES_INDEX } from './generations.ts';

export interface KnowledgePurgeOptions {
  db: Kysely<VoiceDatabase>;
  adapters: AdapterLookup;
  now: () => Date;
  logger: Logger;
}

export class PgKnowledgePurge implements KnowledgePurge {
  readonly #options: KnowledgePurgeOptions;

  constructor(options: KnowledgePurgeOptions) {
    this.#options = options;
  }

  async dropSpaces(orgId: OrgId): Promise<readonly DeletionStoreRecord[]> {
    const { db, adapters, now } = this.#options;
    const rows = await withKnowledge(db, orgId, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.index_state')
        .select(['adapter', 'generation', 'fingerprint'])
        .where('adapter', '!=', POSTGRES_INDEX)
        .orderBy('adapter')
        .orderBy('generation')
        .execute(),
    );
    const byIndex = new Map<string, IndexSpace[]>();
    for (const row of rows) {
      const spaces = byIndex.get(row.adapter) ?? [];
      spaces.push({ orgId, generation: row.generation, fingerprint: row.fingerprint });
      byIndex.set(row.adapter, spaces);
    }
    const records: DeletionStoreRecord[] = [];
    for (const [id, spaces] of byIndex) {
      const index = adapters.adapter('search.index', id);
      if (index === null) throw new Error(`the search index ${id} holds spaces but this build has no adapter for it`);
      for (const space of spaces) {
        await index.dropSpace(space);
        const left = await index.count(space);
        if (left !== 0) throw new Error(`the search index ${id} still counts ${left} chunks in a dropped space`);
      }
      records.push({
        store: 'search_index',
        adapter: id,
        counts: { index_spaces: spaces.length },
        verified_at: now().toISOString(),
      });
    }
    return records;
  }

  /**
   * Nothing to rebuild: searches read the organization's vectors exactly, never through the shared
   * HNSW index (search-postgres QUESTIONS.md Q3), and the service role can't REINDEX an index it doesn't
   * own (QUESTIONS.md Q19). Autovacuum, tightened on knowledge.chunks and knowledge.vectors, reclaims
   * the space. `deleted` names each table as the purge does: `knowledge.vectors`, or `kb_vectors` as
   * the contracts' suite still does.
   */
  async afterPurge(orgId: OrgId, deleted: Readonly<Record<string, number>>): Promise<void> {
    this.#options.logger.info('knowledge purge upkeep: nothing to rebuild', {
      org: orgId,
      vectors: deleted['knowledge.vectors'] ?? deleted.kb_vectors ?? 0,
    });
  }
}

/** The `knowledgePurge` domain service, for the server to wire (api-kit DomainServices). */
export function createKnowledgePurge(options: KnowledgePurgeOptions): KnowledgePurge {
  return new PgKnowledgePurge(options);
}
