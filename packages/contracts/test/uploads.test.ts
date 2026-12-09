// FakeUploadService against its own contract suite (W1-UPL; 8 `uploads`; domains/uploads.ts), the key
// helpers against 10.9, and the fake's own behaviour: IDs from a counter, its clock, its seed control and
// the seeds it refuses, rollback, callers' bugs and the copies it returns.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { OrgId, OrgTransaction } from '../src/common.ts';
import { UPLOAD_LIMITS } from '../src/constants.ts';
import type { UploadKind } from '../src/documents.ts';
import { isDomainError } from '../src/domains/errors.ts';
import { greetingClipKey, uploadFinalKey, uploadFolder, uploadStagingKey } from '../src/domains/uploads.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type FakeUploadSeed, FakeUploadService } from '../src/fakes/uploads.ts';
import { type UploadServiceDriver, uploadServiceContract } from '../src/suites/uploads.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

/**
 * Transactions over the fake: work that throws rolls back what it attached and released. The stored
 * rows are the fake's uploads as they stand (`uploadsOf`). The fake keeps no objects, so the driver's own
 * set stands for the object store: each ready upload it seeds has its original at its final key, as
 * `/complete` leaves it (10.9 step 4), and nothing else changes the set.
 */
function fakeDriver(uploads: FakeUploadService, clock: ManualClock): UploadServiceDriver {
  const objects = new Set<string>();
  return {
    async inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
      const tx = fakeOrgTransaction(orgId);
      try {
        return await work(tx);
      } catch (error) {
        uploads.rollback(tx);
        throw error;
      }
    },
    seedUpload: (orgId, seed) => {
      const upload = uploads.seedUpload(orgId, seed);
      if (upload.finalKey !== null) objects.add(upload.finalKey);
      return upload.id;
    },
    setNow: (at) => clock.set(at),
    uploadRows: (orgId) => uploads.uploadsOf(orgId),
    storedKeys: (prefix) => [...objects].filter((key) => key.startsWith(prefix)),
  };
}

uploadServiceContract('FakeUploadService', {
  create: () => {
    const clock = new ManualClock();
    const uploads = new FakeUploadService({ now: clock.now });
    return { subject: uploads, driver: fakeDriver(uploads, clock) };
  },
});

// The key helpers -------------------------------------------------------------------------------------

describe('Upload keys (10.9 steps 2 and 4)', () => {
  it("builds the staging key, the folder and the final key in it under the organization's own prefixes (12: every key includes the organization's ID)", () => {
    expect(uploadStagingKey('org_a', 'upl_1')).toBe('staging/org_a/upl_1');
    expect(uploadFolder('org_a', 'upl_1')).toBe('orgs/org_a/files/upl_1/');
    expect(uploadFinalKey('org_a', 'upl_1')).toBe('orgs/org_a/files/upl_1/original');
  });

  it("puts a greeting's clips in its upload's folder, one name per clip format (Q256)", () => {
    const wav = { contentType: 'audio/wav', sampleRateHz: 24000, channels: 1 } as const;
    const mp3 = { contentType: 'audio/mpeg', sampleRateHz: 16000, channels: 1 } as const;
    expect(greetingClipKey('org_a', 'upl_1', wav)).toBe('orgs/org_a/files/upl_1/clip-24000-1.wav');
    expect(greetingClipKey('org_a', 'upl_1', mp3)).toBe('orgs/org_a/files/upl_1/clip-16000-1.mp3');
    expect(greetingClipKey('org_a', 'upl_1', wav).startsWith(uploadFolder('org_a', 'upl_1'))).toBe(true);
    expect(greetingClipKey('org_a', 'upl_1', { ...wav, sampleRateHz: 8000 })).not.toBe(
      greetingClipKey('org_a', 'upl_1', wav),
    );
    expect(() => greetingClipKey('org_a', 'upl/1', wav)).toThrow(TypeError);
  });

  it("ends a folder with a slash, so as a prefix it never covers another upload's folder", () => {
    expect(uploadFinalKey('org_a', 'upl_10').startsWith(uploadFolder('org_a', 'upl_1'))).toBe(false);
    expect(uploadFinalKey('org_a', 'upl_1').startsWith(uploadFolder('org_a', 'upl_1'))).toBe(true);
  });

  it("takes a kit organization's UUID and IDs of up to 128 letters, digits, '_' and '-'", () => {
    const kitOrg = '0b9e1c55-3f0a-4c1e-9a43-2f7d0f3f8e21';
    expect(uploadStagingKey(kitOrg, 'upl_01HZX3')).toBe(`staging/${kitOrg}/upl_01HZX3`);
    expect(uploadFinalKey(kitOrg, 'A'.repeat(128))).toBe(`orgs/${kitOrg}/files/${'A'.repeat(128)}/original`);
  });

  it('throws a TypeError for any other ID: one that could name a key under another prefix once in a URL', () => {
    const bad: Array<[OrgId, string]> = [
      ['', 'upl_1'],
      ['org_a', ''],
      ['org/a', 'upl_1'],
      ['org_a/files/upl_9', 'upl_1'],
      ['org_a', 'upl/1'],
      ['..', 'upl_1'],
      ['org_a', '.'],
      ['org_a', '..'],
      ['org\\a', 'upl_1'],
      ['org_a', '%2e%2e'],
      ['org a', 'upl_1'],
      ['org_a', 'upl_1\n'],
      ['org_a', 'upl_é'],
      ['org_a', 'A'.repeat(129)],
      [undefined as unknown as OrgId, 'upl_1'],
    ];
    for (const [orgId, id] of bad) {
      expect(() => uploadStagingKey(orgId, id)).toThrow(TypeError);
      expect(() => uploadFolder(orgId, id)).toThrow(TypeError);
      expect(() => uploadFinalKey(orgId, id)).toThrow(TypeError);
    }
  });
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const OTHER_ORG = 'org_b';

const PRICE_LIST: FakeUploadSeed = {
  kind: 'knowledge_document',
  fileName: 'Price list 2026.pdf',
  status: 'ready',
  checkedType: 'pdf',
  size: 48_213,
};
const GREETING: FakeUploadSeed = {
  kind: 'greeting',
  fileName: 'Greeting.wav',
  status: 'ready',
  checkedType: 'wav',
  size: 812_044,
};

/** The code of the DomainError `work` rejected with; anything else fails the test. */
async function refusalCode(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  throw new Error('expected a refusal (a DomainError)');
}

describe('FakeUploadService', () => {
  it('gives upload IDs from a counter, unique across organizations, and stamps each upload with its clock', () => {
    const clock = new ManualClock();
    const uploads = new FakeUploadService({ now: clock.now });
    const first = uploads.seedUpload(ORG, { kind: 'knowledge_document', fileName: 'Hours.md' });
    clock.advance(60);
    const second = uploads.seedUpload(OTHER_ORG, { kind: 'greeting', fileName: 'Greeting.wav' });
    expect([first.id, second.id]).toEqual(['upl_1', 'upl_2']);
    expect([first.createdAt.toISOString(), second.createdAt.toISOString()]).toEqual([
      '2026-12-04T15:00:00.000Z',
      '2026-12-04T15:01:00.000Z',
    ]);
    for (const upload of [first, second]) {
      expect(upload.expiresAt).toEqual(new Date(upload.createdAt.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS));
    }
  });

  it('skips the IDs seeded uploads took when it counts, and a refused seed takes none', () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    uploads.seedUpload(OTHER_ORG, { kind: 'greeting', fileName: 'Greeting.wav', id: 'upl_1' });
    expect(() => uploads.seedUpload(ORG, { kind: 'greeting', fileName: ' ' })).toThrow(TypeError);
    expect(uploads.seedUpload(ORG, { kind: 'greeting', fileName: 'Welcome.mp3' }).id).toBe('upl_2');
  });

  it('stands still at 2026-01-01T00:00:00Z when given no clock, never reading the system clock (README "Fakes")', async () => {
    const uploads = new FakeUploadService();
    const tx = fakeOrgTransaction(ORG);
    const epoch = new Date(Date.UTC(2026, 0, 1));
    const pending = uploads.seedUpload(ORG, { kind: 'greeting', fileName: 'Greeting.wav' });
    const ready = uploads.seedUpload(ORG, PRICE_LIST);
    for (const upload of [pending, ready]) {
      expect(upload.createdAt).toEqual(epoch);
      expect(upload.expiresAt).toEqual(new Date(epoch.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS));
    }
    expect(await uploads.attach(tx, ready.id, 'knowledge_document')).toEqual({ ...ready, status: 'attached' });
  });

  it('seeds a pending upload with the defaults named, which every reader then answers', async () => {
    const clock = new ManualClock();
    const uploads = new FakeUploadService({ now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const seeded = uploads.seedUpload(ORG, { kind: 'knowledge_document', fileName: 'Hours.md' });
    expect(seeded).toEqual({
      id: 'upl_1',
      kind: 'knowledge_document',
      status: 'pending',
      fileName: 'Hours.md',
      stagingKey: 'staging/org_a/upl_1',
      finalKey: null,
      checkedType: null,
      size: null,
      createdAt: clock.now(),
      expiresAt: new Date(clock.now().getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
    });
    expect(await uploads.get(tx, seeded.id)).toEqual(seeded);
    expect(await uploads.liveKeys(tx)).toEqual({ stagingKeys: ['staging/org_a/upl_1'], folders: [] });
    expect(uploads.uploadsOf(ORG)).toEqual([seeded]);
  });

  it("seeds an attached upload, as other packages' tests need one: its folder is live, attach refuses it and release takes it", async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const tx = fakeOrgTransaction(ORG);
    const greeting = uploads.seedUpload(ORG, { ...GREETING, status: 'attached' });
    expect(greeting).toMatchObject({
      status: 'attached',
      finalKey: 'orgs/org_a/files/upl_1/original',
      checkedType: 'wav',
    });
    expect(await uploads.liveKeys(tx)).toEqual({ stagingKeys: [], folders: ['orgs/org_a/files/upl_1/'] });
    expect(await refusalCode(uploads.attach(tx, greeting.id, 'greeting'))).toBe('conflict');
    expect(await uploads.release(tx, greeting.id, 'greeting')).toBe(true);
    expect(uploads.uploadsOf(ORG)).toEqual([]);
    expect(await uploads.liveKeys(tx)).toEqual({ stagingKeys: [], folders: [] });
  });

  it("refuses to seed what W1-UPL's routes could never leave, with a TypeError, and an ID in use with an Error", () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    uploads.seedUpload(ORG, { kind: 'greeting', fileName: 'Greeting.wav', id: 'upl_greeting' });
    const neverLeft: unknown[] = [
      { kind: 'document', fileName: 'Price list.pdf' },
      { kind: 'greeting', fileName: '   ' },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'deleted' },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'ready' },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'ready', checkedType: 'wav' },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'attached', size: 812_044 },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'pending', checkedType: 'wav' },
      { kind: 'greeting', fileName: 'Greeting.wav', status: 'rejected', size: 812_044 },
      { ...GREETING, checkedType: 'pdf' },
      { ...PRICE_LIST, checkedType: 'mp3' },
      { ...GREETING, size: 0 },
      { ...GREETING, size: 1.5 },
      { ...GREETING, size: UPLOAD_LIMITS.GREETING_MAX_BYTES + 1 },
      { ...PRICE_LIST, status: 'attached', size: UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES + 1 },
      { ...GREETING, createdAt: new Date(Number.NaN) },
      { ...GREETING, id: '' },
      { ...GREETING, id: 'upl/1' },
      { ...GREETING, id: '..' },
    ];
    for (const seed of neverLeft) expect(() => uploads.seedUpload(ORG, seed as FakeUploadSeed)).toThrow(TypeError);
    expect(() => uploads.seedUpload('', GREETING)).toThrow(TypeError);
    expect(() => uploads.seedUpload('org/a', GREETING)).toThrow(TypeError);
    expect(() => uploads.seedUpload(OTHER_ORG, { ...GREETING, id: 'upl_greeting' })).toThrow(/already exists/);
    expect(uploads.uploadsOf(ORG).map((upload) => upload.id)).toEqual(['upl_greeting']);
    expect(uploads.uploadsOf(OTHER_ORG)).toEqual([]);

    const smallest = uploads.seedUpload(ORG, { ...GREETING, size: 1 });
    const largest = uploads.seedUpload(ORG, { ...PRICE_LIST, size: UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES });
    expect([smallest.size, largest.size]).toEqual([1, UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES]);
  });

  it("throws a TypeError for a kind that isn't an upload kind, a caller's bug, and changes nothing", async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const tx = fakeOrgTransaction(ORG);
    const ready = uploads.seedUpload(ORG, PRICE_LIST);
    const taken = uploads.seedUpload(ORG, { ...GREETING, status: 'attached' });
    await expect(uploads.attach(tx, ready.id, 'document' as UploadKind)).rejects.toThrow(TypeError);
    await expect(uploads.release(tx, taken.id, 'audio' as UploadKind)).rejects.toThrow(TypeError);
    expect(uploads.uploadsOf(ORG)).toEqual([ready, taken]);
  });

  it('throws a TypeError for a transaction without an organization, from every method', async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const ready = uploads.seedUpload(ORG, PRICE_LIST);
    const none = fakeOrgTransaction('');
    await expect(uploads.get(none, ready.id)).rejects.toThrow(TypeError);
    await expect(uploads.attach(none, ready.id, 'knowledge_document')).rejects.toThrow(TypeError);
    await expect(uploads.release(none, ready.id, 'knowledge_document')).rejects.toThrow(TypeError);
    await expect(uploads.liveKeys(none)).rejects.toThrow(TypeError);
    expect(uploads.uploadsOf(ORG)).toEqual([ready]);
  });

  it('rolls back what one transaction attached and released, newest first, and nothing of another transaction', async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const document = uploads.seedUpload(ORG, PRICE_LIST);
    const greeting = uploads.seedUpload(ORG, GREETING);
    const taken = uploads.seedUpload(ORG, { ...PRICE_LIST, fileName: 'Menu.pdf', status: 'attached' });
    const first = fakeOrgTransaction(ORG);
    const second = fakeOrgTransaction(ORG);
    await uploads.attach(first, document.id, 'knowledge_document');
    expect(await uploads.release(first, document.id, 'knowledge_document')).toBe(true);
    await uploads.attach(second, greeting.id, 'greeting');
    expect(await uploads.release(first, taken.id, 'knowledge_document')).toBe(true);
    expect(uploads.uploadsOf(ORG)).toEqual([{ ...greeting, status: 'attached' }]);

    expect(uploads.rollback(first)).toBe(3);
    expect(uploads.uploadsOf(ORG)).toEqual([document, { ...greeting, status: 'attached' }, taken]);
    expect(uploads.rollback(first)).toBe(0);
    expect(uploads.rollback(second)).toBe(1);
    expect(uploads.uploadsOf(ORG)).toEqual([document, greeting, taken]);
    expect(uploads.rollback(fakeOrgTransaction(ORG))).toBe(0);
  });

  it("refuses to roll back a change another transaction then built on, which the database's row lock would have kept from happening, and changes nothing", async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const greeting = uploads.seedUpload(ORG, GREETING);
    const document = uploads.seedUpload(ORG, PRICE_LIST);
    const first = fakeOrgTransaction(ORG);
    const second = fakeOrgTransaction(ORG);
    await uploads.attach(first, greeting.id, 'greeting');
    expect(await uploads.release(second, greeting.id, 'greeting')).toBe(true);
    await uploads.attach(first, document.id, 'knowledge_document');
    expect(() => uploads.rollback(first)).toThrow(/upload upl_1 was changed by another transaction/);
    expect(uploads.uploadsOf(ORG)).toEqual([{ ...document, status: 'attached' }]);

    expect(uploads.rollback(second)).toBe(1);
    expect(uploads.uploadsOf(ORG)).toEqual([
      { ...greeting, status: 'attached' },
      { ...document, status: 'attached' },
    ]);
    expect(uploads.rollback(first)).toBe(2);
    expect(uploads.uploadsOf(ORG)).toEqual([greeting, document]);
  });

  it('rolls back a transaction whose change another transaction undid first', async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const greeting = uploads.seedUpload(ORG, GREETING);
    const first = fakeOrgTransaction(ORG);
    const second = fakeOrgTransaction(ORG);
    await uploads.attach(first, greeting.id, 'greeting');
    expect(await uploads.release(second, greeting.id, 'greeting')).toBe(true);
    expect(uploads.rollback(second)).toBe(1);
    expect(uploads.rollback(first)).toBe(1);
    expect(uploads.uploadsOf(ORG)).toEqual([greeting]);
    const third = fakeOrgTransaction(ORG);
    await uploads.attach(third, greeting.id, 'greeting');
    expect(await uploads.release(third, greeting.id, 'greeting')).toBe(true);
    expect(uploads.uploadsOf(ORG)).toEqual([]);
  });

  it("lists the organization's uploads in the order they were seeded, whenever each was made, as they stand, without the released ones", async () => {
    const clock = new ManualClock();
    const uploads = new FakeUploadService({ now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const document = uploads.seedUpload(ORG, PRICE_LIST);
    const greeting = uploads.seedUpload(ORG, GREETING);
    const pending = uploads.seedUpload(ORG, { kind: 'knowledge_document', fileName: 'Hours.md' });
    const earlier = uploads.seedUpload(ORG, {
      ...PRICE_LIST,
      fileName: 'Menu.pdf',
      createdAt: new Date(clock.now().getTime() - UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
    });
    uploads.seedUpload(OTHER_ORG, GREETING);
    await uploads.attach(tx, greeting.id, 'greeting');
    await uploads.attach(tx, document.id, 'knowledge_document');
    await uploads.release(tx, document.id, 'knowledge_document');
    expect(uploads.uploadsOf(ORG)).toEqual([{ ...greeting, status: 'attached' }, pending, earlier]);
    expect(await uploads.liveKeys(tx)).toEqual({
      stagingKeys: [pending.stagingKey],
      folders: [uploadFolder(ORG, greeting.id), uploadFolder(ORG, earlier.id)],
    });
  });

  it('answers copies, so a test changing what it read changes nothing stored', async () => {
    const uploads = new FakeUploadService({ now: new ManualClock().now });
    const tx = fakeOrgTransaction(ORG);
    const createdAt = new Date('2026-12-04T14:00:00Z');
    const seeded = uploads.seedUpload(ORG, { ...PRICE_LIST, createdAt });
    const original = { ...seeded, createdAt: new Date(seeded.createdAt), expiresAt: new Date(seeded.expiresAt) };
    createdAt.setTime(0);
    seeded.fileName = 'Changed.pdf';
    seeded.expiresAt.setTime(0);
    const read = await uploads.get(tx, seeded.id);
    if (read !== null) read.status = 'rejected';
    const attached = await uploads.attach(tx, seeded.id, 'knowledge_document');
    attached.size = 1;
    attached.createdAt.setTime(0);
    const [listed] = uploads.uploadsOf(ORG);
    if (listed !== undefined) listed.finalKey = 'orgs/org_b/files/upl_1/original';
    const keys = await uploads.liveKeys(tx);
    keys.folders.push('orgs/org_a/files/upl_9/');
    keys.stagingKeys.push('staging/org_a/upl_9');
    expect(await uploads.get(tx, seeded.id)).toEqual({ ...original, status: 'attached' });
    expect(await uploads.liveKeys(tx)).toEqual({ stagingKeys: [], folders: ['orgs/org_a/files/upl_1/'] });
  });
});
