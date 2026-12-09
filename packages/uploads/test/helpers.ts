// Test helpers: an Uploads service over the test database, two fake object stores behind the
// contracts' adapter lookup (R2 live, S3 ready), a clock a test moves, and the server's `Services`
// built from them. No real key anywhere: the stores are the contracts' fakes.

import type { Services } from '@devresponse/voice-api-kit';
import { FakeAdapterLookup, FakeBlobStore, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';
import { Uploads } from '../src/service.ts';
import type { UploadTables } from '../src/tables.ts';

/** A clock a test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-09T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line as written. */
export function memoryLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: createLogger({ write: (line) => lines.push(line) }), lines };
}

export interface Harness {
  uploads: Uploads;
  r2: FakeBlobStore;
  s3: FakeBlobStore;
  lookup: FakeAdapterLookup;
  clock: ManualClock;
  logger: Logger;
}

/** An Uploads service over the test database, with both object stores fakes on the harness's clock. */
export function harness(
  database: TestDatabaseHandle,
  options: { clock?: ManualClock; logger?: Logger; r2?: FakeBlobStore; s3?: FakeBlobStore } = {},
): Harness {
  const clock = options.clock ?? new ManualClock();
  const r2 = options.r2 ?? new FakeBlobStore({ id: 'r2', now: clock.now });
  const s3 = options.s3 ?? new FakeBlobStore({ id: 's3', now: clock.now });
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
    now: clock.now,
  });
  const logger = options.logger ?? silentLogger;
  const uploads = new Uploads({ db: database.db as Kysely<VoiceDatabase>, adapters: lookup, logger, now: clock.now });
  return { uploads, r2, s3, lookup, clock, logger };
}

/** The server's `Services` for a test (AGENTS.md "Services"), with this package's `uploads`. */
export function servicesFor(database: TestDatabaseHandle, h: Harness): Services {
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters: h.lookup,
    jobs: {
      send: async () => null,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: h.clock.now,
    logger: h.logger,
    domains: { uploads: h.uploads },
  };
}

/** Deletes every upload row, so each test starts with none (the test's own setup, as the platform). */
export async function clearUploads(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, (tx) => platformDb<UploadTables>(tx).deleteFrom('uploads').execute());
}

/** Every upload row of every organization, as stored. */
export async function allUploadRows(database: TestDatabaseHandle) {
  return withPlatform(database.db, (tx) => platformDb<UploadTables>(tx).selectFrom('uploads').selectAll().execute());
}

const utf8 = new TextEncoder();

/** Small files whose first bytes show each type (the bytes only: nothing here is a whole document). */
export const FILES = {
  pdf: utf8.encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n'),
  docx: Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, ...utf8.encode('[Content_Types].xml')]),
  txt: utf8.encode('Open Monday to Friday, 9 to 5.\nClosed on holidays.\n'),
  md: utf8.encode('# Hours\n\n- Monday to Friday: 9 to 5\n- Saturday: 10 to 2\n'),
  wav: Uint8Array.from([...utf8.encode('RIFF'), 0x24, 0x08, 0, 0, ...utf8.encode('WAVEfmt '), 16, 0, 0, 0, 1, 0, 1, 0]),
  mp3: Uint8Array.from([...utf8.encode('ID3'), 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64]),
  ole: Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]),
};

/** Waits `ms` milliseconds. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
