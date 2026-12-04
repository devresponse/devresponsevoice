// The UploadService contract (W1-UPL; 8 `uploads`; 10.4 "Uploads", "Knowledge", "Agents"; 10.9 "Signed
// uploads"; 7.6 "Drift"; 7.7 "Orphans", "Deletion"; 12). W1-UPL's service passes it against its test
// database, and so does FakeUploadService. The interface can't make an upload: W1-UPL's own routes do
// (10.9 steps 1-4), so the driver seeds uploads as those routes leave them, pending, ready or rejected,
// made now or earlier, and the suite attaches them itself. Every call runs in a transaction the driver
// opens as the organization, which commits when its work resolves and rolls back when it throws. A
// refusal is caught inside its transaction, which then reads the upload again and commits, so a refusal
// that changed anything shows, and one that left the transaction unusable fails the test, even where an
// aborted transaction's COMMIT quietly rolls back, as PostgreSQL's does (QUESTIONS.md Q185). Two tests
// make calls at once, two attaches and two releases of one upload: the driver never queues their
// transactions (TransactionDriver), which each of them checks first (expectConcurrentTransactions), so
// they test the service's own lock or conditional update. Records are compared whole, with toEqual,
// Dates by their time, and the live staging keys and folders, and the stored object keys, sorted.

import { describe, expect } from '@devresponse/voice-testing';
import type { OrgId, OrgTransaction, UploadId } from '../common.ts';
import { UPLOAD_LIMITS } from '../constants.ts';
import type { UploadKind } from '../documents.ts';
import { type DomainError, isDomainError } from '../domains/errors.ts';
import type { AttachedUpload, UploadLiveKeys, UploadRecord, UploadService } from '../domains/uploads.ts';
import type { ExtractableType } from '../vendors/document-extractor.ts';
import type { GreetingType } from '../vendors/greeting-converter.ts';
import {
  type CreateInstance,
  driverMethod,
  expectConcurrentTransactions,
  type SkipOption,
  type SuiteInstance,
  type TransactionDriver,
  testOrSkip,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). An implementation that can't
 * give a feature's driver method lists the feature in `skip`.
 * - `clock`: `setNow`, to show when an upload expires (10.9: "deleted after 24 hours") to the
 *   millisecond: attach refuses a ready upload from its `expiresAt` on, while the live keys stay as they
 *   were and an attached upload never expires. An implementation that leaves time to the database's
 *   clock can't. The expiry refusal is also tested without it, from uploads seeded with a past
 *   `createdAt` (QUESTIONS.md Q189).
 * - `stored-rows`: `uploadRows`, to show release deletes the row, and the file name with it, at its
 *   caller's commit, and a rollback keeps it (7.7 "Deletion"; QUESTIONS.md Q178, Q183).
 * - `storage`: `storedKeys`, to show release never deletes an object, even when its transaction commits
 *   (7.7 "Deletion" step 4; 7.6 "Drift"; QUESTIONS.md Q178).
 */
export type UploadServiceFeature = 'clock' | 'stored-rows' | 'storage';

/**
 * An upload as W1-UPL's own routes leave it, for the driver to seed (10.9 steps 1-4): its kind and the
 * file name given to `POST /v1/uploads`, and once `/complete` accepted it, the type its bytes showed and
 * its real size. `createdAt`: when `POST /v1/uploads` made it, never after now; default now by the
 * subject's clock. The driver stores it, with `expiresAt` UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS later (8
 * `uploads.expires_at`).
 */
export type UploadServiceSeed = (
  | { status: 'pending' | 'rejected'; kind: UploadKind; fileName: string }
  | { status: 'ready'; kind: 'knowledge_document'; fileName: string; checkedType: ExtractableType; size: number }
  | { status: 'ready'; kind: 'greeting'; fileName: string; checkedType: GreetingType; size: number }
) & { createdAt?: Date };

/** What uploadServiceContract needs beyond UploadService, bound to the subject. */
export interface UploadServiceDriver extends TransactionDriver {
  /**
   * Runs `work` in a transaction opened as the organization, as the subject's callers do: it commits when
   * `work` resolves and rolls back when it throws, rethrowing the error. Calls made at once run at once,
   * each in its own transaction (TransactionDriver).
   */
  inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T>;
  /**
   * An upload of the organization, made at `seed.createdAt`, or now by the subject's clock when the seed
   * gives none, as W1-UPL's own routes leave it (8 `uploads`; 10.9): `pending` once `POST /v1/uploads`
   * made it with the kind and the file name (steps 1-2); `rejected` once `/complete` then refused its
   * file (step 4); `ready` once `/complete` then found a file of `size` bytes whose bytes show
   * `checkedType`, and copied it to its final key (step 4). Resolves to its ID, which no other upload of
   * any organization has (10.4 "Format"). The suite seeds only what those routes accept: a type of the
   * kind, a size within the kind's limit (UPLOAD_LIMITS), and a `createdAt` never after now.
   */
  seedUpload(orgId: OrgId, seed: UploadServiceSeed): Awaitable<UploadId>;
  /**
   * Feature `clock`: sets the subject's clock to `at`, which stamps the uploads seeded from then on
   * without a `createdAt` and tells whether an upload's `expiresAt` has come. The suite only moves it
   * forward.
   */
  setNow?(at: Date): unknown;
  /**
   * Feature `stored-rows`: the organization's `uploads` rows exactly as stored (8 `uploads`), in any
   * shape, the file name included as it is stored. The suite looks for an upload's ID and file name in
   * their JSON: both are there while its row stands, and neither once its release commits.
   */
  uploadRows?(orgId: OrgId): Awaitable<ReadonlyArray<unknown>>;
  /**
   * Feature `storage`: the keys the subject's object store holds that start with `prefix`, in any order.
   * A ready upload the driver seeds has its original at its final key, the only object in its folder, as
   * `/complete` leaves it (10.9 step 4).
   */
  storedKeys?(prefix: string): Awaitable<readonly string[]>;
}

/** How uploadServiceContract reaches the service under test, and the features it can't support. */
export interface UploadServiceContractOptions extends SkipOption<UploadServiceFeature> {
  /** A fresh service with no uploads, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<UploadService, UploadServiceDriver>;
}

type Instance = SuiteInstance<UploadService, UploadServiceDriver>;

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_uploads_contract_a';
const ORG_B = 'org_uploads_contract_b';
const MISSING = 'upl_missing_uploads_contract';

/** Monday 7 December 2026, 10:00 in Toronto. */
const NOW = new Date('2026-12-07T15:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// One upload of every type each kind may have (10.9 step 2), each well within its kind's limit.
const PRICE_LIST: UploadServiceSeed = {
  status: 'ready',
  kind: 'knowledge_document',
  fileName: 'Price list 2026.pdf',
  checkedType: 'pdf',
  size: 48_213,
};
const MENU: UploadServiceSeed = {
  status: 'ready',
  kind: 'knowledge_document',
  fileName: 'Menu (français).docx',
  checkedType: 'docx',
  size: 120_448,
};
const FAQ: UploadServiceSeed = {
  status: 'ready',
  kind: 'knowledge_document',
  fileName: 'FAQ.txt',
  checkedType: 'txt',
  size: 3_120,
};
const HOURS: UploadServiceSeed = {
  status: 'ready',
  kind: 'knowledge_document',
  fileName: 'Hours.md',
  checkedType: 'md',
  size: 911,
};
const GREETING: UploadServiceSeed = {
  status: 'ready',
  kind: 'greeting',
  fileName: 'Greeting.wav',
  checkedType: 'wav',
  size: 812_044,
};
const HOLIDAY_GREETING: UploadServiceSeed = {
  status: 'ready',
  kind: 'greeting',
  fileName: 'Holiday greeting.mp3',
  checkedType: 'mp3',
  size: 96_000,
};
const DOCUMENT_ON_ITS_WAY: UploadServiceSeed = {
  status: 'pending',
  kind: 'knowledge_document',
  fileName: 'Services.pdf',
};
const GREETING_ON_ITS_WAY: UploadServiceSeed = { status: 'pending', kind: 'greeting', fileName: 'Welcome.mp3' };
const REFUSED_DOCUMENT: UploadServiceSeed = { status: 'rejected', kind: 'knowledge_document', fileName: 'Scan.pdf' };
const REFUSED_GREETING: UploadServiceSeed = { status: 'rejected', kind: 'greeting', fileName: 'Voicemail.wav' };

/** The seed, made at `ms` (`createdAt`), which a test keeps at or before the subject's now. */
function madeAt(seed: UploadServiceSeed, ms: number): UploadServiceSeed {
  return { ...seed, createdAt: new Date(ms) };
}

/**
 * The upload the routes leave for `seed` (8 `uploads`; 10.9): the keys of 10.9 steps 2 and 4 under the
 * organization (12: "Every key includes the organization's ID"), the checked type, size and final key
 * only once `/complete` accepted it, and expiry 24 hours after it was made.
 */
function asSeeded(orgId: OrgId, id: UploadId, seed: UploadServiceSeed, createdAt: Date): UploadRecord {
  return {
    id,
    kind: seed.kind,
    status: seed.status,
    fileName: seed.fileName,
    stagingKey: `staging/${orgId}/${id}`,
    finalKey: seed.status === 'ready' ? `orgs/${orgId}/files/${id}/original` : null,
    checkedType: seed.status === 'ready' ? seed.checkedType : null,
    size: seed.status === 'ready' ? seed.size : null,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
  };
}

/** The upload as attach leaves it: attached, and nothing else changed. */
function attached(upload: UploadRecord): UploadRecord {
  return { ...upload, status: 'attached' };
}

/**
 * A finished upload's folder, `orgs/{org}/files/{upload}/`: its final key, which asSeeded checked,
 * without `original`. Fails the test for an upload without a final key.
 */
function folderOf(upload: UploadRecord): string {
  const original = `/files/${upload.id}/original`;
  if (upload.finalKey === null || !upload.finalKey.endsWith(original)) {
    throw new Error(`upload ${upload.id} has no final key in its folder`);
  }
  return upload.finalKey.slice(0, -'original'.length);
}

function sorted(keys: readonly string[]): string[] {
  return [...keys].sort();
}

/** The live keys a test expects, each list sorted as UploadSuiteCase.liveKeys sorts the answer. */
function live(stagingKeys: readonly string[], folders: readonly string[]): UploadLiveKeys {
  return { stagingKeys: sorted(stagingKeys), folders: sorted(folders) };
}

/** No live upload. */
const NONE: UploadLiveKeys = live([], []);

/** One test's view of the subject: each call in its own transaction as the organization. */
class UploadSuiteCase {
  readonly driver: UploadServiceDriver;
  readonly service: UploadService;

  constructor(instance: Instance) {
    this.driver = instance.driver;
    this.service = instance.subject;
  }

  /**
   * Seeds an upload and answers it as `get` reads it back, checked against the seed (asSeeded): made at
   * the seed's `createdAt` when it gives one.
   */
  async seed(seed: UploadServiceSeed, orgId: OrgId = ORG_A): Promise<UploadRecord> {
    const id = await this.driver.seedUpload(orgId, seed);
    const upload = await this.get(id, orgId);
    if (upload === null) throw new Error(`get answered null for ${id}, which the driver just seeded`);
    expect(upload.createdAt).toBeInstanceOf(Date);
    expect(Number.isNaN(upload.createdAt.getTime())).toBe(false);
    expect(upload).toEqual(asSeeded(orgId, id, seed, seed.createdAt ?? upload.createdAt));
    return upload;
  }

  get(id: UploadId, orgId: OrgId = ORG_A): Promise<UploadRecord | null> {
    return this.driver.inTransaction(orgId, (tx) => this.service.get(tx, id));
  }

  attach(id: UploadId, kind: UploadKind, orgId: OrgId = ORG_A): Promise<AttachedUpload> {
    return this.driver.inTransaction(orgId, (tx) => this.service.attach(tx, id, kind));
  }

  /**
   * An attach that must be refused: the DomainError it threw, whose message is never empty. The refusal
   * is caught inside the transaction, which then reads the upload again and commits, so anything the
   * refused attach changed would show. The refusal leaves the transaction usable (QUESTIONS.md Q185): the
   * read after it answers what the read before it did, and the commit succeeds. Either failing fails the
   * test, so a transaction a failed statement aborted shows even where its COMMIT quietly rolls back, as
   * PostgreSQL's does.
   */
  async refusedAttach(id: UploadId, kind: UploadKind, orgId: OrgId = ORG_A): Promise<DomainError> {
    const outcome: { refusal?: DomainError; attached: boolean } = { attached: false };
    await this.driver.inTransaction(orgId, async (tx) => {
      const before = await this.service.get(tx, id);
      try {
        await this.service.attach(tx, id, kind);
        outcome.attached = true;
        return;
      } catch (error) {
        if (!isDomainError(error)) throw error;
        outcome.refusal = error;
      }
      let after: UploadRecord | null;
      try {
        after = await this.service.get(tx, id);
      } catch (error) {
        throw new Error(
          `refusing ${id} as ${kind} left the transaction unusable (QUESTIONS.md Q185): get then failed: ${String(error)}`,
        );
      }
      expect(after).toEqual(before);
    });
    if (outcome.attached) throw new Error(`expected attaching ${id} as ${kind} to be refused, but it attached`);
    if (outcome.refusal === undefined) throw new Error(`expected attaching ${id} as ${kind} to be refused`);
    expect(outcome.refusal.message.length).toBeGreaterThan(0);
    return outcome.refusal;
  }

  release(id: UploadId, kind: UploadKind, orgId: OrgId = ORG_A): Promise<boolean> {
    return this.driver.inTransaction(orgId, (tx) => this.service.release(tx, id, kind));
  }

  /** The organization's live keys, each list sorted, so an entry answered twice shows. */
  async liveKeys(orgId: OrgId = ORG_A): Promise<UploadLiveKeys> {
    const answer = await this.driver.inTransaction(orgId, (tx) => this.service.liveKeys(tx));
    return { stagingKeys: sorted(answer.stagingKeys), folders: sorted(answer.folders) };
  }

  /** Each upload as `get` reads it now, and the organization's live keys. */
  async state(uploads: readonly UploadRecord[], orgId: OrgId = ORG_A): Promise<unknown> {
    const now: Array<UploadRecord | null> = [];
    for (const upload of uploads) now.push(await this.get(upload.id, orgId));
    return { uploads: now, liveKeys: await this.liveKeys(orgId) };
  }

  /** Fails unless the driver runs calls made at the same time at the same time (TransactionDriver). */
  async driverRunsCallsAtOnce(orgId: OrgId = ORG_A): Promise<void> {
    await expectConcurrentTransactions(this.driver, orgId);
  }

  /** Feature `clock`: moves the subject's clock to `at`. */
  async setNow(at: Date): Promise<void> {
    await driverMethod(this.driver, 'setNow')(at);
  }

  /**
   * Feature `stored-rows`: the organization's stored `uploads` rows as JSON, in which a test looks for an
   * upload's ID and file name. A bigint, which JSON can't hold, is written as its digits.
   */
  async storedRows(orgId: OrgId = ORG_A): Promise<string> {
    const rows = await driverMethod(this.driver, 'uploadRows')(orgId);
    return JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
  }

  /** Feature `storage`: the keys the subject's object store holds under `prefix`, sorted. */
  async storedKeys(prefix: string): Promise<string[]> {
    return sorted(await driverMethod(this.driver, 'storedKeys')(prefix));
  }

  /** Releases the upload in a transaction whose work then throws, so it rolls back. */
  async releaseRolledBack(upload: UploadRecord, orgId: OrgId = ORG_A): Promise<void> {
    const failure = new Error('the rest of the transaction failed');
    const thrown = await rejectionOf(
      this.driver.inTransaction(orgId, async (tx) => {
        expect(await this.service.release(tx, upload.id, upload.kind)).toBe(true);
        throw failure;
      }),
    );
    expect(thrown).toBe(failure);
  }
}

export function uploadServiceContract(subject: string, options: UploadServiceContractOptions): void {
  /** One test with a fresh instance, disposed of after it; skipped when its feature is in `options.skip`. */
  const test = (
    title: string,
    body: (c: UploadSuiteCase) => Promise<void>,
    feature: UploadServiceFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        await body(new UploadSuiteCase(instance));
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`UploadService contract: ${subject}`, () => {
    describe('get', () => {
      test("answers each upload as W1-UPL's routes left it: kind, status and file name, keys under the organization, and once ready its checked type and size (8 uploads; 10.9 steps 1-4; 12)", async (c) => {
        const seeds = [
          DOCUMENT_ON_ITS_WAY,
          GREETING_ON_ITS_WAY,
          PRICE_LIST,
          MENU,
          FAQ,
          HOURS,
          GREETING,
          HOLIDAY_GREETING,
          REFUSED_DOCUMENT,
          REFUSED_GREETING,
        ];
        const uploads: UploadRecord[] = [];
        for (const seed of seeds) uploads.push(await c.seed(seed));
        expect(new Set(uploads.map((upload) => upload.id)).size).toBe(seeds.length);
        for (const upload of uploads) expect(await c.get(upload.id)).toEqual(upload);
      });

      test("answers null for an upload the organization doesn't have, without an error (domains/uploads.ts)", async (c) => {
        expect(await c.get(MISSING)).toBeNull();
        const upload = await c.seed(PRICE_LIST);
        expect(await c.get(`${upload.id}_missing`)).toBeNull();
        expect(await c.get(MISSING)).toBeNull();
      });

      test(
        'stamps an upload with the time it was made, and it expires 24 hours later (10.9 step 2; 10.9: "deleted after 24 hours")',
        async (c) => {
          await c.setNow(NOW);
          const pending = await c.seed(DOCUMENT_ON_ITS_WAY);
          expect(pending.createdAt).toEqual(NOW);
          expect(pending.expiresAt).toEqual(new Date(NOW.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS));
          const later = new Date(NOW.getTime() + HOUR_MS);
          await c.setNow(later);
          const ready = await c.seed(GREETING);
          expect(ready.createdAt).toEqual(later);
          expect(await c.get(pending.id)).toEqual(pending);
        },
        'clock',
      );
    });

    describe('attach', () => {
      test('attaches a ready knowledge document upload and answers it with its final key, checked type, size and file name, nothing else changed (10.4 "Knowledge"; 10.9 step 5)', async (c) => {
        for (const seed of [PRICE_LIST, MENU, FAQ, HOURS]) {
          const ready = await c.seed(seed);
          expect(await c.attach(ready.id, 'knowledge_document')).toEqual(attached(ready));
          expect(await c.get(ready.id)).toEqual(attached(ready));
        }
      });

      test('attaches a ready greeting upload the same way (10.4 "Agents"; 10.9 step 5)', async (c) => {
        for (const seed of [GREETING, HOLIDAY_GREETING]) {
          const ready = await c.seed(seed);
          expect(await c.attach(ready.id, 'greeting')).toEqual(attached(ready));
          expect(await c.get(ready.id)).toEqual(attached(ready));
        }
      });

      test('attaches an upload once: attaching it again, in the same transaction or a later one, is refused with conflict, and it stays attached (10.9 step 5)', async (c) => {
        const ready = await c.seed(GREETING);
        const again = await c.driver.inTransaction(ORG_A, async (tx) => {
          expect(await c.service.attach(tx, ready.id, 'greeting')).toEqual(attached(ready));
          try {
            await c.service.attach(tx, ready.id, 'greeting');
          } catch (error) {
            return error;
          }
          return null;
        });
        expect(isDomainError(again) ? again.code : again).toBe('conflict');
        expect(await c.get(ready.id)).toEqual(attached(ready));
        expect((await c.refusedAttach(ready.id, 'greeting')).code).toBe('conflict');
        expect(await c.get(ready.id)).toEqual(attached(ready));
      });

      test('of two attaches of one upload at once, exactly one succeeds and the other is refused with conflict (10.9 step 5: attached exactly once)', async (c) => {
        const ready = await c.seed(PRICE_LIST);
        await c.driverRunsCallsAtOnce();
        const outcomes = await Promise.allSettled([
          c.attach(ready.id, 'knowledge_document'),
          c.attach(ready.id, 'knowledge_document'),
        ]);
        const answers = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
        const refusals = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
        expect(answers).toEqual([attached(ready)]);
        expect(refusals.map((error) => (isDomainError(error) ? error.code : error))).toEqual(['conflict']);
        expect(await c.get(ready.id)).toEqual(attached(ready));
      });

      test('refuses an upload of the other kind with invalid_input, and it stays ready: a document is made only from a knowledge_document upload, a greeting only from a greeting upload (10.4 "Knowledge", "Agents")', async (c) => {
        const document = await c.seed(PRICE_LIST);
        const greeting = await c.seed(GREETING);
        expect((await c.refusedAttach(document.id, 'greeting')).code).toBe('invalid_input');
        expect((await c.refusedAttach(greeting.id, 'knowledge_document')).code).toBe('invalid_input');
        expect(await c.get(document.id)).toEqual(document);
        expect(await c.get(greeting.id)).toEqual(greeting);
        expect(await c.attach(document.id, 'knowledge_document')).toEqual(attached(document));
        expect(await c.attach(greeting.id, 'greeting')).toEqual(attached(greeting));
      });

      test("refuses a pending upload with conflict, and it stays pending: /complete hasn't checked it yet (10.9 step 4)", async (c) => {
        const document = await c.seed(DOCUMENT_ON_ITS_WAY);
        const greeting = await c.seed(GREETING_ON_ITS_WAY);
        expect((await c.refusedAttach(document.id, 'knowledge_document')).code).toBe('conflict');
        expect((await c.refusedAttach(greeting.id, 'greeting')).code).toBe('conflict');
        expect(await c.get(document.id)).toEqual(document);
        expect(await c.get(greeting.id)).toEqual(greeting);
      });

      test('refuses a rejected upload with conflict, and it stays rejected (10.9 step 4)', async (c) => {
        const document = await c.seed(REFUSED_DOCUMENT);
        const greeting = await c.seed(REFUSED_GREETING);
        expect((await c.refusedAttach(document.id, 'knowledge_document')).code).toBe('conflict');
        expect((await c.refusedAttach(greeting.id, 'greeting')).code).toBe('conflict');
        expect(await c.get(document.id)).toEqual(document);
        expect(await c.get(greeting.id)).toEqual(greeting);
      });

      test("refuses an upload the organization doesn't have with not_found (domains/uploads.ts)", async (c) => {
        expect((await c.refusedAttach(MISSING, 'knowledge_document')).code).toBe('not_found');
        const greeting = await c.seed(GREETING);
        expect((await c.refusedAttach(`${greeting.id}_missing`, 'greeting')).code).toBe('not_found');
        expect(await c.get(greeting.id)).toEqual(greeting);
      });

      test('checks the kind before the status: an upload of the other kind is refused with invalid_input whether pending, rejected or attached (domains/uploads.ts)', async (c) => {
        const pending = await c.seed(GREETING_ON_ITS_WAY);
        const rejected = await c.seed(REFUSED_DOCUMENT);
        const ready = await c.seed(MENU);
        const taken = await c.attach(ready.id, 'knowledge_document');
        expect((await c.refusedAttach(pending.id, 'knowledge_document')).code).toBe('invalid_input');
        expect((await c.refusedAttach(rejected.id, 'greeting')).code).toBe('invalid_input');
        expect((await c.refusedAttach(taken.id, 'greeting')).code).toBe('invalid_input');
        expect(await c.get(pending.id)).toEqual(pending);
        expect(await c.get(rejected.id)).toEqual(rejected);
        expect(await c.get(taken.id)).toEqual(attached(ready));
      });

      test(
        'refuses a ready upload of either kind from its expiresAt on, with conflict, the kind still checked first, and it stays ready; until then it attaches, and once attached it stays attached (10.9: "uploads finished but never attached, are deleted after 24 hours")',
        async (c) => {
          await c.setNow(NOW);
          const document = await c.seed(PRICE_LIST);
          const greeting = await c.seed(GREETING);
          const lateDocument = await c.seed(MENU);
          const lateGreeting = await c.seed(HOLIDAY_GREETING);
          const expiry = NOW.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS;
          await c.setNow(new Date(expiry - 1));
          expect(await c.attach(document.id, 'knowledge_document')).toEqual(attached(document));
          expect(await c.attach(greeting.id, 'greeting')).toEqual(attached(greeting));
          for (const at of [expiry, expiry + 30 * DAY_MS]) {
            await c.setNow(new Date(at));
            expect((await c.refusedAttach(lateDocument.id, 'knowledge_document')).code).toBe('conflict');
            expect((await c.refusedAttach(lateGreeting.id, 'greeting')).code).toBe('conflict');
            expect((await c.refusedAttach(lateDocument.id, 'greeting')).code).toBe('invalid_input');
            expect((await c.refusedAttach(lateGreeting.id, 'knowledge_document')).code).toBe('invalid_input');
            expect(await c.get(lateDocument.id)).toEqual(lateDocument);
            expect(await c.get(lateGreeting.id)).toEqual(lateGreeting);
            expect(await c.get(document.id)).toEqual(attached(document));
            expect(await c.get(greeting.id)).toEqual(attached(greeting));
          }
        },
        'clock',
      );

      test('without moving the clock: refuses a ready upload of either kind made over 24 hours ago, with conflict, the kind still checked first, while get answers it unchanged and its folder stays live, and attaches one made less than 24 hours ago (10.9: "uploads finished but never attached, are deleted after 24 hours"; QUESTIONS.md Q180, Q189)', async (c) => {
        const fresh = await c.seed(DOCUMENT_ON_ITS_WAY);
        const now = fresh.createdAt.getTime();
        const expired = now - UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS - HOUR_MS;
        const lateDocument = await c.seed(madeAt(PRICE_LIST, expired));
        const lateGreeting = await c.seed(madeAt(GREETING, expired));
        expect((await c.refusedAttach(lateDocument.id, 'knowledge_document')).code).toBe('conflict');
        expect((await c.refusedAttach(lateGreeting.id, 'greeting')).code).toBe('conflict');
        expect((await c.refusedAttach(lateDocument.id, 'greeting')).code).toBe('invalid_input');
        expect((await c.refusedAttach(lateGreeting.id, 'knowledge_document')).code).toBe('invalid_input');
        expect(await c.state([lateDocument, lateGreeting])).toEqual({
          uploads: [lateDocument, lateGreeting],
          liveKeys: live([fresh.stagingKey], [folderOf(lateDocument), folderOf(lateGreeting)]),
        });
        const recent = now - UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS + HOUR_MS;
        const document = await c.seed(madeAt(MENU, recent));
        const greeting = await c.seed(madeAt(HOLIDAY_GREETING, recent));
        expect(await c.attach(document.id, 'knowledge_document')).toEqual(attached(document));
        expect(await c.attach(greeting.id, 'greeting')).toEqual(attached(greeting));
      });

      test('a refusal changes nothing, even when the caller\'s transaction commits, and its message never holds a file name (domains/uploads.ts; 7.7 "Thin payloads")', async (c) => {
        const pending = await c.seed(DOCUMENT_ON_ITS_WAY);
        const rejected = await c.seed(REFUSED_GREETING);
        const document = await c.seed(PRICE_LIST);
        const greeting = await c.seed(HOLIDAY_GREETING);
        const taken = await c.seed(MENU);
        await c.attach(taken.id, 'knowledge_document');
        const uploads = [pending, rejected, document, greeting, taken];
        const before = await c.state(uploads);
        const refusals = [
          await c.refusedAttach(MISSING, 'greeting'),
          await c.refusedAttach(document.id, 'greeting'),
          await c.refusedAttach(greeting.id, 'knowledge_document'),
          await c.refusedAttach(pending.id, 'knowledge_document'),
          await c.refusedAttach(rejected.id, 'greeting'),
          await c.refusedAttach(taken.id, 'knowledge_document'),
        ];
        expect(refusals.map((refusal) => refusal.code)).toEqual([
          'not_found',
          'invalid_input',
          'invalid_input',
          'conflict',
          'conflict',
          'conflict',
        ]);
        for (const refusal of refusals) {
          for (const upload of uploads) expect(refusal.message).not.toContain(upload.fileName);
        }
        expect(await c.state(uploads)).toEqual(before);
      });

      test('an attach whose transaction rolls back leaves the upload ready, and a later attach takes it (10.9 step 5: one transaction with the document or the greeting)', async (c) => {
        const ready = await c.seed(PRICE_LIST);
        const failure = new Error('queueing the processing failed');
        const thrown = await rejectionOf(
          c.driver.inTransaction(ORG_A, async (tx) => {
            expect(await c.service.attach(tx, ready.id, 'knowledge_document')).toEqual(attached(ready));
            throw failure;
          }),
        );
        expect(thrown).toBe(failure);
        expect(await c.get(ready.id)).toEqual(ready);
        expect(await c.liveKeys()).toEqual(live([], [folderOf(ready)]));
        expect(await c.attach(ready.id, 'knowledge_document')).toEqual(attached(ready));
      });
    });

    describe('release', () => {
      test('gives an attached upload up: get answers null, attach refuses it with not_found, and its folder leaves the live keys (7.7 "Deletion"; 7.6 "Drift")', async (c) => {
        const document = await c.seed(PRICE_LIST);
        const greeting = await c.seed(GREETING);
        await c.attach(document.id, 'knowledge_document');
        await c.attach(greeting.id, 'greeting');
        expect(await c.release(document.id, 'knowledge_document')).toBe(true);
        expect(await c.get(document.id)).toBeNull();
        expect((await c.refusedAttach(document.id, 'knowledge_document')).code).toBe('not_found');
        expect(await c.liveKeys()).toEqual(live([], [folderOf(greeting)]));
        expect(await c.get(greeting.id)).toEqual(attached(greeting));
        expect(await c.release(greeting.id, 'greeting')).toBe(true);
        expect(await c.get(greeting.id)).toBeNull();
        expect(await c.liveKeys()).toEqual(NONE);
      });

      test('answers false and changes nothing when there is nothing to release: an upload that isn\'t attached, one of the other kind, one the organization doesn\'t have, one already released (domains/uploads.ts; 7.7: "Every step can safely run twice")', async (c) => {
        const pending = await c.seed(DOCUMENT_ON_ITS_WAY);
        const ready = await c.seed(GREETING);
        const rejected = await c.seed(REFUSED_DOCUMENT);
        const document = await c.seed(PRICE_LIST);
        await c.attach(document.id, 'knowledge_document');
        const uploads = [pending, ready, rejected, document];
        const before = await c.state(uploads);
        expect(await c.release(pending.id, 'knowledge_document')).toBe(false);
        expect(await c.release(ready.id, 'greeting')).toBe(false);
        expect(await c.release(rejected.id, 'knowledge_document')).toBe(false);
        expect(await c.release(document.id, 'greeting')).toBe(false);
        expect(await c.release(MISSING, 'knowledge_document')).toBe(false);
        expect(await c.state(uploads)).toEqual(before);
        expect(await c.release(document.id, 'knowledge_document')).toBe(true);
        expect(await c.release(document.id, 'knowledge_document')).toBe(false);
        expect(await c.get(ready.id)).toEqual(ready);
      });

      test('of two releases of one upload at once, exactly one answers true (domains/uploads.ts)', async (c) => {
        const greeting = await c.seed(GREETING);
        await c.attach(greeting.id, 'greeting');
        await c.driverRunsCallsAtOnce();
        const answers = await Promise.all([c.release(greeting.id, 'greeting'), c.release(greeting.id, 'greeting')]);
        expect(sorted(answers.map(String))).toEqual(['false', 'true']);
        expect(await c.get(greeting.id)).toBeNull();
      });

      test(
        'an attached upload of either kind never expires: long after its expiresAt, get answers it, its folder stays live and release gives it up (10.9: only uploads "never attached" are deleted after 24 hours; 7.7 "Deletion")',
        async (c) => {
          await c.setNow(NOW);
          const document = await c.seed(PRICE_LIST);
          const greeting = await c.seed(GREETING);
          await c.attach(document.id, 'knowledge_document');
          await c.attach(greeting.id, 'greeting');
          await c.setNow(new Date(NOW.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS + 90 * DAY_MS));
          expect(await c.state([document, greeting])).toEqual({
            uploads: [attached(document), attached(greeting)],
            liveKeys: live([], [folderOf(document), folderOf(greeting)]),
          });
          expect(await c.release(document.id, 'knowledge_document')).toBe(true);
          expect(await c.release(greeting.id, 'greeting')).toBe(true);
          expect(await c.state([document, greeting])).toEqual({ uploads: [null, null], liveKeys: NONE });
        },
        'clock',
      );

      test("a release whose transaction rolls back leaves the upload attached (domains/uploads.ts: the row goes in the caller's transaction)", async (c) => {
        const greeting = await c.seed(GREETING);
        await c.attach(greeting.id, 'greeting');
        const failure = new Error('deleting the agent failed');
        const thrown = await rejectionOf(
          c.driver.inTransaction(ORG_A, async (tx) => {
            expect(await c.service.release(tx, greeting.id, 'greeting')).toBe(true);
            throw failure;
          }),
        );
        expect(thrown).toBe(failure);
        expect(await c.get(greeting.id)).toEqual(attached(greeting));
        expect(await c.liveKeys()).toEqual(live([], [folderOf(greeting)]));
        expect(await c.release(greeting.id, 'greeting')).toBe(true);
      });

      test(
        'deletes the row, and the file name with it, at its caller\'s commit, while a rollback keeps it: the stored uploads rows then hold neither the upload\'s ID nor its file name, and after a rollback both (7.7 "Deletion": IDs only once a document is deleted; QUESTIONS.md Q178, Q183)',
        async (c) => {
          // One upload of the organization at a time, so no other row can hold its ID, in a key, or its
          // file name.
          for (const seed of [PRICE_LIST, GREETING]) {
            const upload = await c.seed(seed);
            await c.attach(upload.id, upload.kind);
            await c.releaseRolledBack(upload);
            const kept = await c.storedRows();
            expect(kept).toContain(upload.id);
            expect(kept).toContain(upload.fileName);
            expect(await c.release(upload.id, upload.kind)).toBe(true);
            const rows = await c.storedRows();
            expect(rows).not.toContain(upload.id);
            expect(rows).not.toContain(upload.fileName);
          }
        },
        'stored-rows',
      );

      test(
        'never deletes an object, even when its transaction commits: the original stays at its final key, for deletion step 4 or the drift job to delete (7.7 "Deletion" step 4; 7.6 "Drift"; QUESTIONS.md Q178)',
        async (c) => {
          for (const seed of [PRICE_LIST, GREETING]) {
            const upload = await c.seed(seed);
            await c.attach(upload.id, upload.kind);
            const folder = folderOf(upload);
            const objects = await c.storedKeys(folder);
            expect(objects).toEqual([upload.finalKey]);
            await c.releaseRolledBack(upload);
            expect(await c.storedKeys(folder)).toEqual(objects);
            expect(await c.release(upload.id, upload.kind)).toBe(true);
            expect(await c.get(upload.id)).toBeNull();
            expect(await c.storedKeys(folder)).toEqual(objects);
          }
        },
        'storage',
      );
    });

    describe('liveKeys', () => {
      test('lists the staging key of each pending upload and the folder of each ready or attached upload, orgs/{org}/files/{upload}/, each once, and nothing of a rejected upload (7.7 "Orphans"; 10.9 steps 2 and 4)', async (c) => {
        expect(await c.liveKeys()).toEqual(NONE);
        const pendingDocument = await c.seed(DOCUMENT_ON_ITS_WAY);
        const pendingGreeting = await c.seed(GREETING_ON_ITS_WAY);
        const document = await c.seed(PRICE_LIST);
        const greeting = await c.seed(GREETING);
        const taken = await c.seed(MENU);
        await c.attach(taken.id, 'knowledge_document');
        await c.seed(REFUSED_DOCUMENT);
        await c.seed(REFUSED_GREETING);
        expect(await c.liveKeys()).toEqual(
          live(
            [pendingDocument.stagingKey, pendingGreeting.stagingKey],
            [folderOf(document), folderOf(greeting), folderOf(taken)],
          ),
        );
      });

      test(
        'keeps every live upload\'s staging key or folder, whatever its kind, past its expiresAt: only the row\'s deletion takes it, since work begun before then may still commit (7.7 "Orphans"; 10.9)',
        async (c) => {
          await c.setNow(NOW);
          const pendingDocument = await c.seed(DOCUMENT_ON_ITS_WAY);
          const pendingGreeting = await c.seed(GREETING_ON_ITS_WAY);
          const readyDocument = await c.seed(PRICE_LIST);
          const readyGreeting = await c.seed(HOLIDAY_GREETING);
          const takenDocument = await c.seed(MENU);
          const takenGreeting = await c.seed(GREETING);
          const rejected = await c.seed(REFUSED_DOCUMENT);
          await c.attach(takenDocument.id, 'knowledge_document');
          await c.attach(takenGreeting.id, 'greeting');
          const expected = live(
            [pendingDocument.stagingKey, pendingGreeting.stagingKey],
            [readyDocument, readyGreeting, takenDocument, takenGreeting].map(folderOf),
          );
          const expiry = NOW.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS;
          for (const at of [expiry - 1, expiry, expiry + 7 * DAY_MS]) {
            await c.setNow(new Date(at));
            expect(await c.liveKeys()).toEqual(expected);
          }
          expect(await c.get(pendingDocument.id)).toEqual(pendingDocument);
          expect(await c.get(pendingGreeting.id)).toEqual(pendingGreeting);
          expect(await c.get(readyDocument.id)).toEqual(readyDocument);
          expect(await c.get(readyGreeting.id)).toEqual(readyGreeting);
          expect(await c.get(rejected.id)).toEqual(rejected);
        },
        'clock',
      );
    });

    describe('tenant isolation', () => {
      test('one organization can\'t read, attach or release another\'s uploads, which stay as they were (12; AGENTS.md "Tenant isolation")', async (c) => {
        const document = await c.seed(PRICE_LIST, ORG_A);
        const pending = await c.seed(GREETING_ON_ITS_WAY, ORG_A);
        const greeting = await c.seed(GREETING, ORG_A);
        await c.attach(greeting.id, 'greeting', ORG_A);
        for (const upload of [document, pending, greeting]) expect(await c.get(upload.id, ORG_B)).toBeNull();
        expect((await c.refusedAttach(document.id, 'knowledge_document', ORG_B)).code).toBe('not_found');
        expect((await c.refusedAttach(document.id, 'greeting', ORG_B)).code).toBe('not_found');
        expect((await c.refusedAttach(pending.id, 'greeting', ORG_B)).code).toBe('not_found');
        expect((await c.refusedAttach(greeting.id, 'greeting', ORG_B)).code).toBe('not_found');
        expect(await c.release(greeting.id, 'greeting', ORG_B)).toBe(false);
        expect(await c.liveKeys(ORG_B)).toEqual(NONE);
        expect(await c.get(document.id, ORG_A)).toEqual(document);
        expect(await c.get(pending.id, ORG_A)).toEqual(pending);
        expect(await c.get(greeting.id, ORG_A)).toEqual(attached(greeting));
        expect(await c.attach(document.id, 'knowledge_document', ORG_A)).toEqual(attached(document));
      });

      test('each organization\'s live keys are its own, and changes in one leave the other\'s uploads as they were (12; 10.4 "Format": an ID names one upload)', async (c) => {
        const documentOfA = await c.seed(PRICE_LIST, ORG_A);
        const pendingOfA = await c.seed(DOCUMENT_ON_ITS_WAY, ORG_A);
        const documentOfB = await c.seed(PRICE_LIST, ORG_B);
        const greetingOfB = await c.seed(GREETING, ORG_B);
        expect(new Set([documentOfA.id, pendingOfA.id, documentOfB.id, greetingOfB.id]).size).toBe(4);
        await c.attach(greetingOfB.id, 'greeting', ORG_B);
        await c.attach(documentOfB.id, 'knowledge_document', ORG_B);
        const keysOfA = live([pendingOfA.stagingKey], [folderOf(documentOfA)]);
        expect(await c.liveKeys(ORG_A)).toEqual(keysOfA);
        expect(await c.liveKeys(ORG_B)).toEqual(live([], [folderOf(documentOfB), folderOf(greetingOfB)]));
        expect(await c.release(greetingOfB.id, 'greeting', ORG_B)).toBe(true);
        expect(await c.liveKeys(ORG_A)).toEqual(keysOfA);
        expect(await c.liveKeys(ORG_B)).toEqual(live([], [folderOf(documentOfB)]));
        expect(await c.get(documentOfA.id, ORG_A)).toEqual(documentOfA);
        expect(await c.get(pendingOfA.id, ORG_A)).toEqual(pendingOfA);
      });
    });
  });
}

/** What `work` rejected with; fails the test when it resolved. */
async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected the transaction to roll back, but it committed');
}
