// What the organization purge asks of knowledge (7.7 "Organization purge"; briefs QUESTIONS.md Q14;
// QUESTIONS.md Q257). W1-API's purge job deletes an organization's objects, by prefix in every store,
// and its rows, in batches in every organization table the database's catalog lists, knowledge's
// included. Two steps need W1-KNOW's own knowledge, and W1-API may not import its package: dropping the
// organization's spaces in the search indexes that keep them outside the database (7.6), which W1-KNOW's
// `kb_index_state` lists, and the upkeep of W1-KNOW's vector indexes once the rows are gone (7.7: "A
// large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum"). W1-KNOW
// implements this and passes knowledgePurgeContract; the purge reaches it with
// `domain(services, 'knowledgePurge')`.
//
// The purge's order (7.7): the `deletions` record as `running`, with its log entry; `dropSpaces`, whose
// answer is the record's evidence for the search indexes; the objects; the rows; `afterPurge`; the
// record `verified`, with each store's counts.

import type { OrgId } from '../common.ts';
import type { DeletionStoreRecord } from '../documents.ts';

/** Implemented by W1-KNOW. */
export interface KnowledgePurge {
  /**
   * Drops every space the organization has in a search index outside the database: for each
   * `kb_index_state` row of the organization whose index isn't Postgres, `SearchIndex.dropSpace` on
   * that index, then `count` on the space, which must read 0. Postgres keeps no spaces: its chunks and
   * vectors are rows, and go with the organization's rows. Call it before the rows are deleted,
   * because the rows list the spaces.
   *
   * Resolves to the deletion record's evidence for the indexes (7.7 step 5), which the purge adds to
   * the record's `stores` as it is: one `DeletionStoreRecord` for each index the organization has
   * spaces in, with `store` `search_index`, `adapter` the index's ID, `counts.index_spaces` how many of
   * its spaces that index held, and `verified_at` when the last of them counted 0. So the record names
   * the indexes that held the organization's chunks, whatever is bound now. Empty when the organization
   * keeps nothing outside the database.
   *
   * Throws while an index fails, or still counts chunks in a space it dropped, so the purge tries
   * again later; what it dropped stays dropped. Dropping again what is already gone is harmless, so
   * running it again after a crash is safe, and every call answers for every space the rows list,
   * those an earlier call dropped included: the answer of the call that finishes is complete. It never
   * touches another organization's spaces, even ones with the same generation and fingerprint.
   */
  dropSpaces(orgId: OrgId): Promise<readonly DeletionStoreRecord[]>;
  /**
   * Once the organization's rows are gone: the upkeep the deletion calls for, such as rebuilding the
   * vector indexes of `kb_vectors` when the purge removed enough rows to slow them (7.7). `deleted` is
   * how many rows the purge deleted from each table, by table name, as its certificate counts them;
   * W1-KNOW judges from it whether the upkeep is worth running. Throws when the upkeep failed: the
   * purge tries it again, and the organization's data is already gone by then.
   */
  afterPurge(orgId: OrgId, deleted: Readonly<Record<string, number>>): Promise<void>;
}
