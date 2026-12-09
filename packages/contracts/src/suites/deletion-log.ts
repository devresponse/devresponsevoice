// The DeletionLog contract (7.7 "Restores"; QUESTIONS.md Q245, Q254). The integrator's deletion log
// (apps/server) passes it, and so does FakeDeletionLog.
//
// The suite uses only the interface and the driver of the subject's bucket, which does what the
// interface can't express: read what the bucket holds, make it refuse writes, and set the clock the
// subject logs by. `options.create()` returns a fresh subject, with an empty bucket, for every test.
// Every entry it checks must also read back as infra's replay reads it: the key's time and the body's
// `logged_at` agree, and the key is the one `deletionLogKey` gives for the body's record.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  DELETION_LOG_PREFIX,
  type DeletionLogEntry,
  DeletionLogEntrySchema,
  type DeletionRecord,
  deletionLogKey,
  loggedAtOfKey,
} from '../documents.ts';
import type { DeletionLog } from '../domains/deletion-log.ts';
import { DomainError } from '../domains/errors.ts';
import type { CreateInstance, SuiteInstance } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/** One object in the log's bucket, as stored. */
export interface DeletionLogObject {
  key: string;
  body: string;
}

/**
 * The subject's bucket and clock, bound to the subject. The integrator implements it over the
 * contracts' FakeBlobStore and a clock it moves; FakeDeletionLog's run implements it over the fake's
 * controls. A method may return a promise, which the suite awaits.
 */
export interface DeletionLogDriver {
  /** Every object the subject's bucket holds, in key order. */
  objects(): Awaitable<DeletionLogObject[]>;
  /** While `unavailable` is true, the bucket refuses every write; once it is false, it takes them again. */
  setUnavailable(unavailable: boolean): Awaitable<unknown>;
  /** Sets the clock the subject logs by to `at`. */
  setClock(at: Date): Awaitable<unknown>;
}

/** How deletionLogContract reaches the deletion log under test. */
export interface DeletionLogContractOptions {
  /** A fresh deletion log, over an empty bucket, and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<DeletionLog, DeletionLogDriver>;
  /** Milliseconds allowed per test. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<DeletionLog, DeletionLogDriver>;

const AT = new Date('2026-12-09T14:05:07.123Z');

/** A knowledge document's deletion, just requested (7.7 step 1). */
const RUNNING: DeletionRecord = {
  id: 'del_dlog_1',
  org_id: 'org_dlog_a',
  subject: 'knowledge_document',
  subject_id: 'doc_dlog_1',
  actor: 'usr_dlog_ana',
  status: 'running',
  requested_at: '2026-12-09T13:00:00.000Z',
  verified_at: null,
  stores: [],
};

/** The same deletion once every store is confirmed empty, with each store's counts (7.7 step 5). */
const VERIFIED: DeletionRecord = {
  ...RUNNING,
  status: 'verified',
  verified_at: '2026-12-09T13:02:00.000Z',
  stores: [
    {
      store: 'database',
      adapter: 'postgres',
      counts: { kb_chunks: 12, kb_vectors: 12 },
      verified_at: '2026-12-09T13:01:30.000Z',
    },
    { store: 'object_storage', adapter: 'r2', counts: { objects: 1 }, verified_at: '2026-12-09T13:02:00.000Z' },
    { store: 'object_storage', adapter: 's3', counts: { objects: 0 }, verified_at: '2026-12-09T13:02:00.000Z' },
  ],
};

/** An organization's purge when its retention ends (6.4, 7.7 "Organization purge"), which a store failed. */
const PURGE_FAILED: DeletionRecord = {
  id: 'del_dlog_2',
  org_id: 'org_dlog_b',
  subject: 'org',
  subject_id: 'org_dlog_b',
  actor: 'system',
  status: 'failed',
  requested_at: '2026-12-09T12:00:00.000Z',
  verified_at: null,
  stores: [{ store: 'object_storage', adapter: 'r2', counts: {}, verified_at: null }],
};

export function deletionLogContract(name: string, options: DeletionLogContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /** One test. `create` gives a fresh instance; every instance the test made is disposed of after it. */
  const test = (title: string, body: (create: () => Promise<Instance>) => Promise<void>): void => {
    it(
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            return instance;
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`DeletionLog contract: ${name}`, () => {
    test("logs a record as one new object, keyed by the service's clock, not by the record's own times (Q245)", async (create) => {
      const { subject, driver } = await create();
      await driver.setClock(AT);
      const appended = await subject.append(RUNNING);
      expect(appended.loggedAt.toISOString()).toBe(AT.toISOString());
      expect(appended.key).toBe(deletionLogKey(RUNNING, AT));
      expect(appended.key.startsWith(`${DELETION_LOG_PREFIX}2026/12/09/`)).toBe(true);
      const objects = await driver.objects();
      expect(objects.map((object) => object.key)).toEqual([appended.key]);
      expect(readBack(objects)).toEqual([{ logged_at: AT.toISOString(), record: RUNNING }]);
    });

    test("logs a verified deletion's evidence and an organization purge as given, IDs and counts only (7.7 step 5)", async (create) => {
      const { subject, driver } = await create();
      await driver.setClock(AT);
      const verified = await subject.append(VERIFIED);
      const purge = await subject.append(PURGE_FAILED);
      const objects = await driver.objects();
      expect(objects.map((object) => object.key)).toEqual([verified.key, purge.key]);
      expect(readBack(objects).map((entry) => entry.record)).toEqual([VERIFIED, PURGE_FAILED]);
    });

    test('writes a new entry for every call and never overwrites one, even within one millisecond', async (create) => {
      const { subject, driver } = await create();
      await driver.setClock(AT);
      const first = await subject.append(RUNNING);
      const second = await subject.append(VERIFIED);
      const third = await subject.append(VERIFIED);
      expect(first.loggedAt.toISOString()).toBe(AT.toISOString());
      expect(second.loggedAt.getTime()).toBeGreaterThan(first.loggedAt.getTime());
      expect(third.loggedAt.getTime()).toBeGreaterThan(second.loggedAt.getTime());
      expect(new Set([first.key, second.key, third.key]).size).toBe(3);
      const objects = await driver.objects();
      expect(objects.map((object) => object.key)).toEqual([first.key, second.key, third.key]);
      expect(readBack(objects).map((entry) => entry.record.status)).toEqual(['running', 'verified', 'verified']);
    });

    test("refuses a record the contracts refuse, as the caller's mistake, and writes nothing (7.7 step 1)", async (create) => {
      const { subject, driver } = await create();
      await driver.setClock(AT);
      const named = { ...RUNNING, file_name: 'Price list.pdf' } as DeletionRecord;
      const unverified: DeletionRecord = { ...VERIFIED, verified_at: null };
      const strayId: DeletionRecord = { ...RUNNING, id: 'del/../x' };
      for (const record of [named, unverified, strayId]) {
        const refused = await rejection(subject.append(record));
        expect(refused).not.toBeNull();
        expect(refused?.domainError).toBe(false);
      }
      expect(await driver.objects()).toEqual([]);
    });

    test("answers DomainError('unavailable'), with the failure as its cause, while the bucket refuses, and logs again once it takes writes", async (create) => {
      const { subject, driver } = await create();
      await driver.setClock(AT);
      await driver.setUnavailable(true);
      expect(await rejection(subject.append(RUNNING))).toEqual({ domainError: true, code: 'unavailable', cause: true });
      expect(await driver.objects()).toEqual([]);
      await driver.setUnavailable(false);
      const appended = await subject.append(RUNNING);
      const objects = await driver.objects();
      expect(objects.map((object) => object.key)).toEqual([appended.key]);
      expect(readBack(objects).map((entry) => entry.record)).toEqual([RUNNING]);
    });
  });
}

/**
 * The entries as infra's replay reads them (infra/src/deletion-log.ts): each body parses, its
 * `logged_at` is the time in its key, and its key is the one `deletionLogKey` gives for its record.
 */
function readBack(objects: readonly DeletionLogObject[]): DeletionLogEntry[] {
  return objects.map(({ key, body }) => {
    const entry = DeletionLogEntrySchema.parse(JSON.parse(body));
    const at = loggedAtOfKey(key);
    expect(at?.toISOString()).toBe(entry.logged_at);
    expect(deletionLogKey(entry.record, new Date(entry.logged_at))).toBe(key);
    return entry;
  });
}

/** What `append` threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(
  promise: Promise<unknown>,
): Promise<{ domainError: boolean; code?: string; cause?: boolean } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (!(error instanceof DomainError)) return { domainError: false };
    return { domainError: true, code: error.code, cause: error.cause !== undefined };
  }
}
