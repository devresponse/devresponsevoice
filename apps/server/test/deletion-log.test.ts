// The integrator's deletion log (contracts QUESTIONS.md Q254) over the contracts' FakeBlobStore:
// deletionLogContract, then what the suite doesn't cover: the stored content type and the line a
// refused write leaves in the log.

import { type DeletionRecord, DomainError, VendorError } from '@devresponse/voice-contracts';
import { FakeBlobStore } from '@devresponse/voice-contracts/fakes';
import { deletionLogContract } from '@devresponse/voice-contracts/suites';
import { createLogger } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createDeletionLog } from '../src/deletion-log.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }
}

const utf8 = new TextDecoder();

deletionLogContract('apps/server over a BlobStore', {
  create: () => {
    const clock = new ManualClock();
    const store = new FakeBlobStore({ now: clock.now });
    return {
      subject: createDeletionLog({ store, now: clock.now }),
      driver: {
        objects: () => store.keys().map((key) => ({ key, body: utf8.decode(store.bytesOf(key) ?? new Uint8Array()) })),
        setUnavailable: (unavailable: boolean) =>
          unavailable ? store.failAlways('unavailable', { method: 'put' }) : store.recover(),
        setClock: (at: Date) => clock.set(at),
      },
    };
  },
});

const RECORD: DeletionRecord = {
  id: 'del_server_1',
  org_id: 'org_server_a',
  subject: 'knowledge_document',
  subject_id: 'doc_server_1',
  actor: 'usr_server_ana',
  status: 'running',
  requested_at: '2026-12-09T14:05:00.000Z',
  verified_at: null,
  stores: [],
};

describe('the deletion log over a BlobStore', () => {
  it('stores each entry as JSON', async () => {
    const store = new FakeBlobStore();
    const log = createDeletionLog({ store, now: () => new Date('2026-12-09T14:05:07.123Z') });
    const { key } = await log.append(RECORD);
    expect((await store.head(key))?.contentType).toBe('application/json');
  });

  it("reports a write the bucket refused with the deletion's ID and status, and keeps the store's failure as the cause", async () => {
    const store = new FakeBlobStore();
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger({ write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>) });
    const log = createDeletionLog({ store, now: () => new Date('2026-12-09T14:05:07.123Z'), logger });
    store.failNext('auth', { method: 'put' });
    const refused = await log.append(RECORD).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DomainError);
    expect((refused as DomainError).code).toBe('unavailable');
    expect((refused as DomainError).cause).toBeInstanceOf(VendorError);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'warn',
      msg: 'deletion log write failed',
      deletion_id: 'del_server_1',
      status: 'running',
      error: { name: 'VendorError' },
    });
    expect(store.keys()).toEqual([]);
  });
});
