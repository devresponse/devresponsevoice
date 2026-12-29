// The organization purge's knowledge half (contracts KnowledgePurge, Q257) against
// knowledgePurgeContract, on the test database, with FakeSearchIndex standing in for each external index.

import { EMBEDDING_DIMENSIONS, type IndexSpace, type OrgId } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeSearchIndex, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { type ExternalIndexId, knowledgePurgeContract } from '@devresponse/voice-contracts/suites';
import { createLogger } from '@devresponse/voice-core';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll } from '@devresponse/voice-testing';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { PgKnowledgePurge } from '../src/purge.ts';

const database = useTestDatabase();

beforeAll(async () => {
  await database.seedOrg('org_purge_a');
  await database.seedOrg('org_purge_b');
});

function unitVector(): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  vector[0] = 1;
  return vector;
}

knowledgePurgeContract('PgKnowledgePurge', {
  create: async () => {
    await withKnowledgePlatform(database.db, (tx) =>
      kdb(tx).deleteFrom('knowledge.index_state').where('org_id', 'like', 'org_purge_%').execute(),
    );
    const indexes: Record<ExternalIndexId, FakeSearchIndex> = {
      turbopuffer: new FakeSearchIndex({ id: 'turbopuffer' }),
      kosha: new FakeSearchIndex({ id: 'kosha' }),
    };
    const postgres = new FakeSearchIndex({ id: 'postgres' });
    const adapters = new FakeAdapterLookup({
      bindings: [fakeBinding('search.index', ['postgres', 'turbopuffer', 'kosha'])],
      adapters: {
        'search.index': {
          postgres: () => postgres,
          turbopuffer: () => indexes.turbopuffer,
          kosha: () => indexes.kosha,
        },
      },
    });
    const subject = new PgKnowledgePurge({
      db: database.db,
      adapters,
      now: () => new Date('2026-12-09T09:00:00Z'),
      logger: createLogger({ write: () => {} }),
    });
    return {
      subject,
      driver: {
        async addSpace(index: ExternalIndexId, space: IndexSpace, chunks: number) {
          // One active space per index (knowledge.index_state_one_active); the purge drops every status.
          await withKnowledge(database.db, space.orgId as OrgId, async (tx) => {
            const active = await kdb(tx)
              .selectFrom('knowledge.index_state')
              .select('generation')
              .where('adapter', '=', index)
              .where('status', '=', 'active')
              .executeTakeFirst();
            await kdb(tx)
              .insertInto('knowledge.index_state')
              .values({
                org_id: space.orgId,
                adapter: index,
                generation: space.generation,
                fingerprint: space.fingerprint,
                status: active === undefined ? 'active' : 'retired',
              })
              .execute();
          });
          await indexes[index].ensureSpace(space);
          await indexes[index].upsert(
            space,
            Array.from({ length: chunks }, (_, i) => ({
              id: `chk_${space.orgId}_${space.generation}_${i}`,
              docId: 'doc_1',
              text: `passage ${i}`,
              vector: unitVector(),
              lang: 'en',
              kind: 'document' as const,
            })),
          );
        },
        count: (index: ExternalIndexId, space: IndexSpace) => indexes[index].count(space),
        failIndex(index: ExternalIndexId, failing: boolean) {
          if (failing) indexes[index].failAlways('unavailable');
          else indexes[index].recover();
        },
      },
    };
  },
});
