import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type DeletionRecord, deletionLogEntry, deletionLogKey } from '@devresponse/voice-contracts';
import { FakeBlobStore } from '@devresponse/voice-contracts/fakes';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { dayPrefixes, REPLAY_MARGIN_MS, readDeletionLog, replayFrom } from '../src/deletion-log.ts';
import { directoryLogSource } from '../src/dir-store.ts';

const record = (id: string, status: DeletionRecord['status'] = 'running'): DeletionRecord => ({
  id,
  org_id: 'org_a',
  subject: 'knowledge_document',
  subject_id: `doc_${id}`,
  actor: 'usr_1',
  status,
  requested_at: '2026-12-09T13:00:00.000Z',
  verified_at: status === 'verified' ? '2026-12-09T13:01:00.000Z' : null,
  stores:
    status === 'verified'
      ? [{ store: 'database', adapter: 'postgres', counts: { kb_chunks: 3 }, verified_at: '2026-12-09T13:01:00.000Z' }]
      : [],
});

const body = (text: string) => new Blob([text]).stream();

describe('the days a replay lists', () => {
  it('runs from the restore point to now', () => {
    expect(dayPrefixes(new Date('2026-12-30T23:59:00Z'), new Date('2027-01-01T00:00:00Z'))).toEqual([
      'deletions/2026/12/30/',
      'deletions/2026/12/31/',
      'deletions/2027/01/01/',
    ]);
  });
});

describe('reading the log after a restore point', () => {
  const restorePoint = new Date('2026-12-09T14:05:00Z');
  const now = new Date('2026-12-10T09:00:00Z');

  async function store(entries: [DeletionRecord, string][]): Promise<FakeBlobStore> {
    const blobs = new FakeBlobStore();
    for (const [r, at] of entries) {
      await blobs.put(deletionLogKey(r, new Date(at)), body(deletionLogEntry(r, new Date(at))));
    }
    return blobs;
  }

  it('returns only what was logged after the point, oldest first, through the BlobStore', async () => {
    const blobs = await store([
      [record('del_c'), '2026-12-10T08:00:00.000Z'],
      [record('del_a'), '2026-12-09T14:04:59.999Z'],
      [record('del_b'), '2026-12-09T14:05:00.001Z'],
      [record('del_b', 'verified'), '2026-12-09T14:06:00.000Z'],
    ]);
    const entries = await readDeletionLog(blobs, restorePoint, now);
    expect(entries.map((e) => [e.record.id, e.record.status])).toEqual([
      ['del_b', 'running'],
      ['del_b', 'verified'],
      ['del_c', 'running'],
    ]);
  });

  it('starts a replay 10 minutes before the restore point, so an entry logged just before its commit is kept', async () => {
    expect(REPLAY_MARGIN_MS).toBe(600_000);
    const blobs = await store([
      [record('del_early'), '2026-12-09T13:54:59.999Z'],
      [record('del_straddle'), '2026-12-09T14:04:30.000Z'],
    ]);
    const entries = await readDeletionLog(blobs, replayFrom(restorePoint), now);
    expect(entries.map((e) => e.record.id)).toEqual(['del_straddle']);
  });

  it('stops on an object it does not know, rather than replay part of the log', async () => {
    const blobs = await store([[record('del_a'), '2026-12-09T15:00:00.000Z']]);
    await blobs.put('deletions/2026/12/09/stray.json', body('{}'));
    await expect(readDeletionLog(blobs, restorePoint, now)).rejects.toThrow();
  });

  it('stops on an entry whose body does not match its key', async () => {
    const blobs = new FakeBlobStore();
    const at = new Date('2026-12-09T15:00:00.000Z');
    await blobs.put(deletionLogKey(record('del_a'), at), body(deletionLogEntry(record('del_b'), at)));
    await expect(readDeletionLog(blobs, restorePoint, now)).rejects.toThrow();
  });

  const dir = mkdtempSync(join(tmpdir(), 'voice-infra-log-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a local copy of the bucket the same way', async () => {
    for (const [r, at] of [
      [record('del_a'), '2026-12-09T13:00:00.000Z'],
      [record('del_b'), '2026-12-09T15:00:00.000Z'],
    ] as const) {
      const key = deletionLogKey(r, new Date(at));
      mkdirSync(join(dir, dirname(key)), { recursive: true });
      writeFileSync(join(dir, key), deletionLogEntry(r, new Date(at)));
    }
    const entries = await readDeletionLog(directoryLogSource(dir), restorePoint, now);
    expect(entries.map((e) => e.record.id)).toEqual(['del_b']);
    await expect(directoryLogSource(dir).get('deletions/../../etc/passwd')).rejects.toThrow();
    expect(() => directoryLogSource(join(dir, 'missing'))).toThrow();
  });
});
