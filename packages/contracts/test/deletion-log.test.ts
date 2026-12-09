// The deletion log's key and body (7.7 "Restores"; QUESTIONS.md Q245): what W1-KNOW and W1-API write
// and infra's replay reads after a point-in-time restore.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  DELETION_LOG_PREFIX,
  DeletionLogEntrySchema,
  type DeletionRecord,
  deletionLogEntry,
  deletionLogKey,
  loggedAtOfKey,
} from '../src/documents.ts';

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
