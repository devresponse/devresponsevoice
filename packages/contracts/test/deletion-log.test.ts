// The deletion log's key and body (7.7 "Restores"; QUESTIONS.md Q245): what W1-KNOW and W1-API write
// and infra's replay reads after a point-in-time restore. Then FakeDeletionLog against
// deletionLogContract (Q254), and its own controls.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  DELETION_LOG_PREFIX,
  DeletionLogEntrySchema,
  type DeletionRecord,
  deletionLogEntry,
  deletionLogKey,
  loggedAtOfKey,
} from '../src/documents.ts';
import { FakeDeletionLog } from '../src/fakes/deletion-log.ts';
import { deletionLogContract } from '../src/suites/deletion-log.ts';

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

describe('the deletion log', () => {
  it('keys each entry by its day and the millisecond it was logged, so a listing sorts by time', () => {
    const key = deletionLogKey(record('del_01'), new Date('2026-12-09T14:05:07.123Z'));
    expect(key).toBe('deletions/2026/12/09/20261209T140507123Z.del_01.running.json');
    expect(key.startsWith(DELETION_LOG_PREFIX)).toBe(true);
    expect(loggedAtOfKey(key)?.toISOString()).toBe('2026-12-09T14:05:07.123Z');
  });

  it('gives each change of a deletion its own key, so no entry is overwritten', () => {
    const at = new Date('2026-12-09T14:05:07.123Z');
    const later = new Date('2026-12-09T14:05:07.124Z');
    const keys = new Set([
      deletionLogKey(record('del_01'), at),
      deletionLogKey(record('del_01', 'verified'), at),
      deletionLogKey(record('del_01'), later),
      deletionLogKey(record('del_02'), at),
    ]);
    expect(keys.size).toBe(4);
  });

  it('refuses an ID that could leave the layout', () => {
    for (const id of ['del/../x', 'del.x', 'del x', '']) {
      expect(() => deletionLogKey({ id, status: 'running' }, new Date())).toThrow();
    }
  });

  it('knows no key that is not its own', () => {
    for (const key of [
      'deletions/2026/12/09/other.json',
      'uploads/2026/12/09/20261209T140507123Z.del_01.running.json',
      'deletions/2026/12/09/20261209T140507123Z.del_01.deleting.json',
      'deletions/2026/13/09/20261309T140507123Z.del_01.running.json',
    ]) {
      expect(loggedAtOfKey(key)).toBeNull();
    }
  });

  it('writes the record with the time it was logged, and reads it back', () => {
    const at = new Date('2026-12-09T14:05:07.123Z');
    const parsed = DeletionLogEntrySchema.parse(JSON.parse(deletionLogEntry(record('del_01', 'verified'), at)));
    expect(parsed).toEqual({ logged_at: '2026-12-09T14:05:07.123Z', record: record('del_01', 'verified') });
  });

  it('refuses a record the contracts refuse, such as one carrying a file name (7.7 step 1)', () => {
    const named = { ...record('del_02'), file_name: 'Price list.pdf' } as DeletionRecord;
    expect(() => deletionLogEntry(named, new Date())).toThrow();
    expect(() =>
      DeletionLogEntrySchema.parse({ logged_at: '2026-12-09T14:05:07.123+01:00', record: record('del_03') }),
    ).toThrow();
  });
});

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }
}

deletionLogContract('FakeDeletionLog', {
  create: () => {
    const clock = new ManualClock();
    const subject = new FakeDeletionLog({ now: clock.now });
    return {
      subject,
      driver: {
        objects: () => subject.objects(),
        setUnavailable: (unavailable: boolean) => subject.setUnavailable(unavailable),
        setClock: (at: Date) => clock.set(at),
      },
    };
  },
});

describe('FakeDeletionLog', () => {
  it('stands still at 2026-01-01 without a clock, and logs each entry a millisecond after the one before', async () => {
    const log = new FakeDeletionLog();
    const first = await log.append(record('del_01'));
    const second = await log.append(record('del_01', 'verified'));
    expect(first.loggedAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(second.loggedAt.toISOString()).toBe('2026-01-01T00:00:00.001Z');
    expect(log.entries()).toEqual([
      { logged_at: '2026-01-01T00:00:00.000Z', record: record('del_01') },
      { logged_at: '2026-01-01T00:00:00.001Z', record: record('del_01', 'verified') },
    ]);
  });

  it('logs after the entry before it when its clock goes back, so the key order stays the order logged', async () => {
    const clock = new ManualClock();
    const log = new FakeDeletionLog({ now: clock.now });
    clock.set(new Date('2026-12-09T14:05:07.123Z'));
    await log.append(record('del_01'));
    clock.set(new Date('2026-12-09T14:00:00.000Z'));
    const later = await log.append(record('del_02'));
    expect(later.loggedAt.toISOString()).toBe('2026-12-09T14:05:07.124Z');
    expect(log.entries().map((entry) => entry.record.id)).toEqual(['del_01', 'del_02']);
  });

  it('writes nothing while unavailable, and keeps what it logged before', async () => {
    const log = new FakeDeletionLog();
    await log.append(record('del_01'));
    log.setUnavailable(true);
    await expect(log.append(record('del_02'))).rejects.toThrow(/couldn't be recorded/);
    log.setUnavailable(false);
    expect(log.entries().map((entry) => entry.record.id)).toEqual(['del_01']);
  });
});
