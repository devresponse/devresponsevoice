// Uploads against the contracts' UploadService suite on Postgres (contracts Q177 to Q192), with every
// optional feature (clock, stored-rows, storage), and the tenant isolation AGENTS.md asks for: one
// organization never reads, attaches, releases or lists another's uploads.

import {
  type OrgId,
  type OrgTransaction,
  UPLOAD_LIMITS,
  type UploadId,
  uploadFinalKey,
  uploadStagingKey,
} from '@devresponse/voice-contracts';
import type { FakeBlobStore } from '@devresponse/voice-contracts/fakes';
import {
  type UploadServiceDriver,
  type UploadServiceSeed,
  uploadServiceContract,
} from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { CONTENT_TYPE_OF } from '../src/types.ts';
import { allUploadRows, clearUploads, harness, type ManualClock } from './helpers.ts';

const database = useTestDatabase();

const CONTRACT_ORGS = ['org_uploads_contract_a', 'org_uploads_contract_b'];
const ORG_A = 'org_upl_a';
const ORG_B = 'org_upl_b';

beforeAll(async () => {
  for (const org of [...CONTRACT_ORGS, ORG_A, ORG_B]) await database.seedOrg(org);
});

afterEach(async () => {
  await clearUploads(database);
});

/**
 * Seeds an upload as the routes leave it (10.9 steps 1-4): the row, and for a ready upload its
 * original at its final key in the live store, the only object in its folder.
 */
async function seedRow(
  orgId: OrgId,
  seed:
    | UploadServiceSeed
    | (Omit<UploadServiceSeed, 'status'> & { status: 'attached'; checkedType: 'pdf'; size: number }),
  clock: ManualClock,
  store: FakeBlobStore,
): Promise<UploadId> {
  const id = newId('upload');
  const createdAt = seed.createdAt ?? clock.now();
  const done = seed.status === 'ready' || seed.status === 'attached';
  const checkedType = done && 'checkedType' in seed ? seed.checkedType : null;
  const size = done && 'size' in seed ? seed.size : null;
  const declared = checkedType ?? (seed.kind === 'greeting' ? 'wav' : 'pdf');
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', (db) =>
      db
        .insertInto('core.uploads')
        .values({
          id,
          org_id: orgId,
          kind: seed.kind,
          file_name: seed.fileName,
          declared_type: CONTENT_TYPE_OF[declared],
          declared_size_bytes: String(size ?? 1_000),
          checked_type: checkedType,
          size_bytes: size === null ? null : String(size),
          staging_key: uploadStagingKey(orgId, id),
          final_key: done ? uploadFinalKey(orgId, id) : null,
          storage_id: store.id,
          status: seed.status,
          created_at: createdAt,
          expires_at: new Date(createdAt.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
        })
        .execute(),
    ),
  );
  if (done) store.seed(uploadFinalKey(orgId, id), 'checked file', CONTENT_TYPE_OF[declared]);
  return id;
}

uploadServiceContract('Uploads on Postgres', {
  create: async () => {
    await clearUploads(database);
    const h = harness(database);
    const driver: UploadServiceDriver = {
      inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
      seedUpload: (orgId, seed) => seedRow(orgId, seed, h.clock, h.r2),
      setNow: (at) => h.clock.set(at),
      uploadRows: (orgId) =>
        withOrg(database.db, orgId, (tx) =>
          inModule(tx, 'core', (db) => db.selectFrom('core.uploads').selectAll().execute()),
        ),
      storedKeys: (prefix) => h.r2.keys().filter((key) => key.startsWith(prefix)),
    };
    return { subject: h.uploads, driver };
  },
});

describe('Uploads: tenant isolation (AGENTS.md; 12)', () => {
  it("never shows, attaches, releases or lists another organization's uploads, and its rows can't be read as that organization", async () => {
    const h = harness(database);
    const ready = await seedRow(
      ORG_A,
      { status: 'ready', kind: 'knowledge_document', fileName: 'Price list.pdf', checkedType: 'pdf', size: 1_234 },
      h.clock,
      h.r2,
    );
    const attached = await seedRow(
      ORG_A,
      { status: 'attached', kind: 'knowledge_document', fileName: 'Menu.pdf', checkedType: 'pdf', size: 99 },
      h.clock,
      h.r2,
    );
    const pending = await seedRow(ORG_A, { status: 'pending', kind: 'greeting', fileName: 'Hello.wav' }, h.clock, h.r2);
    const asB = <T>(work: (tx: OrgTransaction) => Promise<T>) => withOrg(database.db, ORG_B, work);

    for (const id of [ready, attached, pending]) expect(await asB((tx) => h.uploads.get(tx, id))).toBeNull();
    const refusal = await asB((tx) => h.uploads.attach(tx, ready, 'knowledge_document')).catch((error) => error);
    expect(refusal.code).toBe('not_found');
    expect(await asB((tx) => h.uploads.release(tx, attached, 'knowledge_document'))).toBe(false);
    expect(await asB((tx) => h.uploads.liveKeys(tx))).toEqual({ stagingKeys: [], folders: [] });
    expect(
      await asB((tx) => inModule(tx, 'core', (db) => db.selectFrom('core.uploads').selectAll().execute())),
    ).toEqual([]);
    // Row-level security refuses a row written for another organization.
    const wrongOrg = await asB((tx) =>
      inModule(tx, 'core', (db) =>
        db.updateTable('core.uploads').set({ status: 'attached' }).where('id', '=', ready).returning('id').execute(),
      ),
    );
    expect(wrongOrg).toEqual([]);

    const rows = await allUploadRows(database);
    expect(rows.map((row) => [row.id, row.org_id, row.status]).sort()).toEqual(
      [
        [ready, ORG_A, 'ready'],
        [attached, ORG_A, 'attached'],
        [pending, ORG_A, 'pending'],
      ].sort(),
    );
    expect(await withOrg(database.db, ORG_A, (tx) => h.uploads.get(tx, ready))).toMatchObject({ status: 'ready' });
  });

  it('throws a TypeError for a kind that is not an upload kind, a caller bug, and changes nothing', async () => {
    const h = harness(database);
    const ready = await seedRow(
      ORG_A,
      { status: 'ready', kind: 'greeting', fileName: 'Hello.wav', checkedType: 'wav', size: 10 },
      h.clock,
      h.r2,
    );
    const attach = withOrg(database.db, ORG_A, (tx) => h.uploads.attach(tx, ready, 'audio' as 'greeting'));
    await expect(attach).rejects.toThrow(TypeError);
    expect(await withOrg(database.db, ORG_A, (tx) => h.uploads.get(tx, ready))).toMatchObject({ status: 'ready' });
  });
});
