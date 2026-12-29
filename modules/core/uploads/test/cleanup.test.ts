// The 24-hour cleanup (10.9: "Uploads never finished, and uploads finished but never attached, are
// deleted after 24 hours"; contracts Q179; section 16 "unfinished and never-attached uploads cleaned
// up"): rows before objects, an attach that commits keeps its upload, and the job as the runner runs it.

import { UPLOAD_LIMITS, uploadFinalKey, uploadStagingKey } from '@devresponse/voice-contracts';
import { FakeBlobStore } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobContext } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { cleanupUploads } from '../src/jobs.ts';
import {
  allUploadRows,
  clearUploads,
  FILES,
  type Harness,
  harness,
  ManualClock,
  pause,
  servicesFor,
  silentLogger,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_upl_clean_a';
const OTHER = 'org_upl_clean_b';
const HOUR = 3_600_000;

beforeAll(async () => {
  await database.seedOrg(ORG);
  await database.seedOrg(OTHER);
});

afterEach(async () => {
  await clearUploads(database);
});

/** An upload made through the service, its file sent and, unless `pending`, completed. */
async function upload(h: Harness, state: 'pending' | 'ready' | 'rejected' | 'attached', orgId = ORG): Promise<string> {
  const created = await h.uploads.create(orgId, {
    kind: 'knowledge_document',
    fileName: 'Hours.pdf',
    contentType: 'application/pdf',
    sizeBytes: 100,
  });
  const id = created.upload.id;
  await h.r2.uploadThroughSignedUrl(created.putUrl, state === 'rejected' ? FILES.txt : FILES.pdf, 'application/pdf');
  if (state === 'pending') return id;
  await h.uploads.complete(orgId, id, () => true);
  if (state === 'attached') await withOrg(database.db, orgId, (tx) => h.uploads.attach(tx, id, 'knowledge_document'));
  return id;
}

async function ids(): Promise<string[]> {
  return (await allUploadRows(database)).map((row) => row.id).sort();
}

describe('the 24-hour cleanup', () => {
  it('deletes unfinished, rejected and never-attached uploads 24 hours after they were made, with their objects, and keeps attached and younger ones', async () => {
    const h = harness(database);
    const pending = await upload(h, 'pending');
    const ready = await upload(h, 'ready');
    const rejected = await upload(h, 'rejected');
    const attached = await upload(h, 'attached');
    const elsewhere = await upload(h, 'ready', OTHER);
    // A file sent again after completion: an orphan staging object the cleanup takes with the row.
    h.r2.seed(uploadStagingKey(ORG, ready), 'late write');
    h.clock.advance(HOUR);
    const young = await upload(h, 'pending');
    const youngReady = await upload(h, 'ready');

    h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS - HOUR - 1);
    expect(await h.uploads.cleanupExpired()).toEqual({ deleted: 0, failedObjects: 0 });
    expect((await ids()).length).toBe(7);

    h.clock.advance(1);
    expect(await h.uploads.cleanupExpired()).toEqual({ deleted: 4, failedObjects: 0 });
    expect(await ids()).toEqual([attached, young, youngReady].sort());
    for (const id of [pending, ready, rejected]) {
      expect(h.r2.bytesOf(uploadStagingKey(ORG, id))).toBeNull();
      expect(h.r2.bytesOf(uploadFinalKey(ORG, id))).toBeNull();
    }
    expect(h.r2.bytesOf(uploadFinalKey(OTHER, elsewhere))).toBeNull();
    expect(h.r2.bytesOf(uploadFinalKey(ORG, attached))).toEqual(FILES.pdf);
    expect(h.r2.bytesOf(uploadStagingKey(ORG, young))).toEqual(FILES.pdf);
    expect(h.r2.bytesOf(uploadFinalKey(ORG, youngReady))).toEqual(FILES.pdf);

    h.clock.advance(30 * 24 * HOUR);
    expect(await h.uploads.cleanupExpired()).toEqual({ deleted: 2, failedObjects: 0 });
    expect(await ids()).toEqual([attached]);
    expect(await withOrg(database.db, ORG, (tx) => h.uploads.release(tx, attached, 'knowledge_document'))).toBe(true);
  });

  it('deletes each row and commits before it deletes any object (rows before objects, contracts Q179)', async () => {
    const seen: Array<{ key: string; rowStands: boolean }> = [];
    const clock = new ManualClock();
    class WatchingStore extends FakeBlobStore {
      override async delete(key: string): Promise<void> {
        const rows = await allUploadRows(database);
        seen.push({ key, rowStands: rows.some((row) => key.includes(row.id)) });
        await super.delete(key);
      }
    }
    const h = harness(database, { clock, r2: new WatchingStore({ id: 'r2', now: clock.now }) });
    const pending = await upload(h, 'pending');
    const ready = await upload(h, 'ready');
    seen.length = 0;
    clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    expect((await h.uploads.cleanupExpired()).deleted).toBe(2);
    expect(seen.map((entry) => entry.key).sort()).toEqual(
      [
        uploadStagingKey(ORG, pending),
        uploadFinalKey(ORG, pending),
        uploadStagingKey(ORG, ready),
        uploadFinalKey(ORG, ready),
      ].sort(),
    );
    expect(seen.every((entry) => !entry.rowStands)).toBe(true);
  });

  it('an attach in progress that commits keeps its upload and its file; one that rolls back lets the cleanup take it', async () => {
    for (const commits of [true, false]) {
      const h = harness(database);
      const id = await upload(h, 'ready');
      h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS - 1);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let attached: () => void = () => {};
      const attachedYet = new Promise<void>((resolve) => {
        attached = resolve;
      });
      const attach = withOrg(database.db, ORG, async (tx) => {
        await h.uploads.attach(tx, id, 'knowledge_document');
        attached();
        await gate;
        if (!commits) throw new Error('the rest of the transaction failed');
      }).catch((error: Error) => error.message);
      await attachedYet;
      h.clock.advance(1);
      const cleanup = h.uploads.cleanupExpired();
      await pause(150); // the cleanup's DELETE now waits for the attach's row lock
      release();
      await attach;
      const result = await cleanup;
      if (commits) {
        expect(result.deleted).toBe(0);
        expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, id))).toMatchObject({ status: 'attached' });
        expect(h.r2.bytesOf(uploadFinalKey(ORG, id))).toEqual(FILES.pdf);
      } else {
        expect(result.deleted).toBe(1);
        expect(await ids()).toEqual([]);
        expect(h.r2.bytesOf(uploadFinalKey(ORG, id))).toBeNull();
      }
      await clearUploads(database);
    }
  });

  it('an attach after the cleanup deleted the upload gets not_found', async () => {
    const h = harness(database);
    const id = await upload(h, 'ready');
    h.clock.set(new Date(h.clock.now().getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS));
    await h.uploads.cleanupExpired();
    const refusal = await withOrg(database.db, ORG, (tx) => h.uploads.attach(tx, id, 'knowledge_document')).catch(
      (error) => error,
    );
    expect(refusal.code).toBe('not_found');
  });

  it('leaves an object whose delete fails as an orphan, still deleting the row, and counts it; works in batches', async () => {
    const h = harness(database);
    await upload(h, 'ready');
    await upload(h, 'pending');
    await upload(h, 'rejected');
    h.r2.failNext('unavailable', { method: 'delete' });
    h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    const result = await h.uploads.cleanupExpired({ batch: 2 });
    expect(result).toEqual({ deleted: 3, failedObjects: 1 });
    expect(await ids()).toEqual([]);
    expect(h.r2.keys().length).toBeLessThanOrEqual(1);
  });

  it('deletes objects from the store that holds them after storage fails over', async () => {
    const h = harness(database);
    const id = await upload(h, 'ready');
    h.lookup.switchTo('storage', 's3', { by: 'auto', reason: 'test' });
    h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    expect((await h.uploads.cleanupExpired()).deleted).toBe(1);
    expect(h.r2.bytesOf(uploadFinalKey(ORG, id))).toBeNull();
  });

  it('runs as the scheduled job `uploads.cleanup`, every 15 minutes, with no data', async () => {
    const h = harness(database);
    await upload(h, 'pending');
    h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    expect(cleanupUploads.name).toBe('uploads.cleanup');
    expect(cleanupUploads.schedules).toEqual([{ cron: '*/15 * * * *', tz: 'UTC', data: {} }]);
    const job = {
      id: 'job_1',
      name: cleanupUploads.name,
      data: {},
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger: silentLogger,
      db: database.db,
      send: sendNothing(),
      services: servicesFor(database, h),
    } as unknown as JobContext<Record<string, never>>;
    await cleanupUploads.run(job);
    expect(await ids()).toEqual([]);
  });
});
