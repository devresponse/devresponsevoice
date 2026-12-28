// The organization purge's knowledge half (contracts KnowledgePurge, Q257) against
// knowledgePurgeContract, on the test database, with FakeSearchIndex standing in for each external index.

import { EMBEDDING_DIMENSIONS, type IndexSpace, type OrgId } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeSearchIndex, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { type ExternalIndexId, knowledgePurgeContract } from '@devresponse/voice-contracts/suites';
import { createLogger } from '@devresponse/voice-core';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll } from '@devresponse/voice-testing';
import { PgKnowledgePurge } from '../src/purge.ts';
import type { KnowledgeDatabase } from '../src/tables.ts';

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
    await withPlatform(database.db, (tx) =>
      platformDb<KnowledgeDatabase>(tx).deleteFrom('kb_index_state').where('org_id', 'like', 'org_purge_%').execute(),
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
          await withOrg(database.db, space.orgId as OrgId, (tx) =>
            orgDb<KnowledgeDatabase>(tx)
              .insertInto('kb_index_state')
              .values({
                org_id: space.orgId,
                adapter: index,
                generation: space.generation,
                fingerprint: space.fingerprint,
                status: 'active',
              })
              .execute(),
          );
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
