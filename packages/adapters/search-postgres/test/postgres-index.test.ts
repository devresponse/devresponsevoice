// The Postgres SearchIndex against searchIndexContract (10.6; contracts Q92) on the test database,
// whose migrations include W1-KNOW's knowledge tables. The driver writes the source tables the
// adapter searches (`sourceWrites`), creates an organization per space, and slows searches past their
// timeout by holding a lock on `kb_vectors`. Vendor failures (`failures`) can't be injected into our
// own database: they are skipped and reported as such.

import type { IndexedChunk, IndexSpace, OrgTransaction } from '@devresponse/voice-contracts';
import { type SearchIndexDriver, searchIndexContract } from '@devresponse/voice-contracts/suites';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';
import { createPostgresSearchIndex, vectorText } from '../src/index.ts';

const database = useTestDatabase();
let orgs = 0;

type Removal = { chunkIds: string[] } | { docId: string };

/** Writes the source tables as W1-KNOW's pipeline does: a chunk, its owner, and its row in the space's generation. */
async function writeChunks(space: IndexSpace, chunks: IndexedChunk[]): Promise<void> {
  await withOrg(database.db, space.orgId, async (tx) => {
    const db = sqlDb(tx);
    for (const chunk of chunks) {
      if (chunk.kind === 'document') {
        await sql`INSERT INTO kb_docs (id, org_id, upload_id, type, status)
          VALUES (${chunk.docId}, ${space.orgId}, 'upl_test', 'txt', 'ready') ON CONFLICT (id) DO NOTHING`.execute(db);
      } else {
        await sql`INSERT INTO org_facts (id, org_id, kind, payload)
          VALUES (${chunk.docId}, ${space.orgId}, ${chunk.kind}, '{}'::jsonb) ON CONFLICT (id) DO NOTHING`.execute(db);
      }
      const docId = chunk.kind === 'document' ? chunk.docId : null;
      const factId = chunk.kind === 'document' ? null : chunk.docId;
      await sql`INSERT INTO kb_chunks (id, org_id, kind, doc_id, fact_id, seq, text, language, token_count, source)
        VALUES (${chunk.id}, ${space.orgId}, ${chunk.kind}, ${docId}, ${factId}, 0, ${chunk.text}, ${chunk.lang}, 1,
          ${chunk.kind === 'document' ? 'text_layer' : 'fact'})
        ON CONFLICT (id) DO UPDATE SET text = excluded.text, language = excluded.language`.execute(db);
      await sql`INSERT INTO kb_vectors (org_id, chunk_id, generation, fingerprint, embedding)
        VALUES (${space.orgId}, ${chunk.id}, ${space.generation}, ${space.fingerprint}, ${vectorText(chunk.vector)}::vector)
        ON CONFLICT (chunk_id, generation) DO UPDATE SET embedding = excluded.embedding`.execute(db);
    }
  });
}

/** Takes chunks out of the space's generation, then deletes chunks no generation holds any more. */
async function removeChunks(space: IndexSpace, by: Removal | null): Promise<void> {
  await withOrg(database.db, space.orgId, async (tx) => {
    const db = sqlDb(tx);
    if (by === null) {
      await sql`DELETE FROM kb_vectors WHERE generation = ${space.generation}`.execute(db);
    } else if ('chunkIds' in by) {
      await sql`DELETE FROM kb_vectors WHERE generation = ${space.generation} AND chunk_id = ANY(${by.chunkIds}::text[])`.execute(
        db,
      );
    } else {
      await sql`DELETE FROM kb_vectors v USING kb_chunks c
        WHERE c.id = v.chunk_id AND v.generation = ${space.generation} AND coalesce(c.doc_id, c.fact_id) = ${by.docId}`.execute(
        db,
      );
    }
    await sql`DELETE FROM kb_chunks c WHERE NOT EXISTS (SELECT 1 FROM kb_vectors v WHERE v.chunk_id = c.id)`.execute(
      db,
    );
  });
}

/** The organization's transaction, without table types: the driver writes with raw SQL. */
function sqlDb(tx: OrgTransaction): Kysely<unknown> {
  return orgDb<unknown>(tx) as unknown as Kysely<unknown>;
}

searchIndexContract('postgres', {
  skip: ['failures'],
  create: async () => {
    await database.ready();
    const subject = createPostgresSearchIndex({ db: database.db });
    let release: (() => void) | null = null;
    let held: Promise<void> | null = null;
    const driver: SearchIndexDriver = {
      newOrgId: async () => {
        orgs += 1;
        const id = `org_search_${orgs}`;
        await database.seedOrg(id);
        return id;
      },
      sourceWrites: {
        upsert: (space, chunks) => writeChunks(space, chunks),
        remove: (space, by) => removeChunks(space, by),
        dropSpace: (space) => removeChunks(space, null),
      },
      // A lock on kb_vectors that every search waits on, until its statement timeout cancels it.
      slowSearches: async () => {
        let locked: () => void = () => {};
        const taken = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        held = withPlatform(database.db, async (tx) => {
          await sql`LOCK TABLE kb_vectors IN ACCESS EXCLUSIVE MODE`.execute(platformDb(tx));
          locked();
          await released;
        });
        await taken;
      },
    };
    return {
      subject,
      driver,
      dispose: async () => {
        release?.();
        await held;
      },
    };
  },
});

describe('PostgresSearchIndex', () => {
  it('finds a chunk by any word of a question when searching by keyword alone (QUESTIONS.md Q4)', async () => {
    await database.ready();
    const index = createPostgresSearchIndex({ db: database.db });
    await database.seedOrg('org_search_any');
    const space = { orgId: 'org_search_any', generation: 1, fingerprint: 'test:1024' };
    const vector = new Array<number>(1024).fill(0);
    vector[0] = 1;
    const chunk = { docId: 'doc_any', vector, lang: 'en', kind: 'document' } as const;
    await writeChunks(space, [
      { ...chunk, id: 'chk_any_parking', text: 'Free parking is behind the building.' },
      { ...chunk, id: 'chk_any_cards', text: 'We accept cards and cash.' },
      { ...chunk, id: 'chk_any_both', text: 'Parking tickets are paid by cards at the machine. Parking is patrolled.' },
    ]);
    const query = { mode: 'keyword', topK: 8, timeoutMs: 5000 } as const;
    const ids = async (text: string) => (await index.search(space, { ...query, text })).map((hit) => hit.chunkId);
    expect(await ids('Is there somewhere with parking near you?')).toEqual(['chk_any_both', 'chk_any_parking']);
    // Every word first, whatever the rank of the others.
    expect((await ids('free parking'))[0]).toBe('chk_any_parking');
    expect(await ids("where's the !(garage & | :*")).toEqual([]);
    // A hybrid search still wants every word: only the vector finds these.
    const hybrid = await index.search(space, { ...query, mode: 'hybrid', vector, text: 'somewhere with parking' });
    expect(hybrid.every((hit) => hit.matchedBy.join() === 'vector')).toBe(true);
  });

  it('matches English and French by their own stemming (7.6 "Search")', async () => {
    await database.ready();
    const index = createPostgresSearchIndex({ db: database.db });
    await database.seedOrg('org_search_lang');
    const space = { orgId: 'org_search_lang', generation: 1, fingerprint: 'test:1024' };
    const vector = new Array<number>(1024).fill(0);
    vector[0] = 1;
    await writeChunks(space, [
      { id: 'chk_lang_en', docId: 'doc_lang', text: 'We are parking the cars', vector, lang: 'en', kind: 'document' },
      {
        id: 'chk_lang_fr',
        docId: 'doc_lang',
        text: 'Les stationnements sont gratuits',
        vector,
        lang: 'fr',
        kind: 'document',
      },
    ]);
    const query = { mode: 'keyword', topK: 8, timeoutMs: 5000 } as const;
    expect((await index.search(space, { ...query, text: 'park' })).map((hit) => hit.chunkId)).toEqual(['chk_lang_en']);
    expect((await index.search(space, { ...query, text: 'stationnement' })).map((hit) => hit.chunkId)).toEqual([
      'chk_lang_fr',
    ]);
  });

  it('a check fails as a VendorError when the database refuses it', async () => {
    const index = createPostgresSearchIndex({
      db: { transaction: () => ({ execute: async () => Promise.reject(new Error('down')) }) } as never,
    });
    await expect(index.check()).rejects.toMatchObject({
      name: 'VendorError',
      kind: 'unavailable',
      adapter: 'postgres',
    });
  });
});
