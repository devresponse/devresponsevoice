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
// The purge's order (7.7): the `deletions` record as `running`, with its log entry; `dropSpaces`; the
// objects; the rows; `afterPurge`; the record `verified`, with each store's counts.

import type { OrgId } from '../common.ts';

/** Implemented by W1-KNOW. */
export interface KnowledgePurge {
  /**
   * Drops every space the organization has in a search index outside the database: for each
   * `kb_index_state` row of the organization whose index isn't Postgres, `SearchIndex.dropSpace` on
   * that index, then `count` on the space, which must read 0. Postgres keeps no spaces: its chunks and
   * vectors are rows, and go with the organization's rows. Call it before the rows are deleted,
   * because the rows list the spaces.
   *
   * Throws while an index fails, or still counts chunks in a space it dropped, so the purge tries
   * again later; what it dropped stays dropped. Once nothing is left it does nothing, so running it
   * again after a crash is safe. It never touches another organization's spaces, even ones with the
   * same generation and fingerprint.
   */
  dropSpaces(orgId: OrgId): Promise<void>;
  /**
   * Once the organization's rows are gone: the upkeep the deletion calls for, such as rebuilding the
   * vector indexes of `kb_vectors` when the purge removed enough rows to slow them (7.7). `deleted` is
   * how many rows the purge deleted from each table, by table name, as its certificate counts them;
   * W1-KNOW judges from it whether the upkeep is worth running. Throws when the upkeep failed: the
   * purge tries it again, and the organization's data is already gone by then.
   */
  afterPurge(orgId: OrgId, deleted: Readonly<Record<string, number>>): Promise<void>;
}
