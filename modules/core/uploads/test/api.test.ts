// POST /v1/uploads and POST /v1/uploads/{id}/complete through the API kit (10.4 "Uploads", 10.9
// "Signed uploads", 12), with the browser's PUT through the fake store's signed URL. Section 16's
// upload tests, one each: a wrong type, an oversized file, an expired URL, completing another
// organization's upload, bytes that don't match the declared type, and a write through the upload URL
// after completion that never reaches the checked file (the cleanup is in cleanup.test.ts).

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import {
  type BlobStore,
  type KitCaller,
  type OrgId,
  UPLOAD_LIMITS,
  uploadFinalKey,
  uploadStagingKey,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { FakeBlobStore } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { routes } from '../src/routes.ts';
import type { UploadView } from '../src/service.ts';
import {
  clearUploads,
  FILES,
  type Harness,
  harness,
  ManualClock,
  memoryLogger,
  servicesFor,
  silentLogger,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_upl_api_a';
const OTHER = 'org_upl_api_b';

beforeAll(async () => {
  await database.seedOrg(ORG);
  await database.seedOrg(OTHER);
});

afterEach(async () => {
  await clearUploads(database);
});

function caller(permissions: VoicePermission[], orgId: OrgId = ORG): KitCaller {
  const issued = Date.parse('2026-12-09T14:00:00Z');
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'api_key', id: 'key_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(issued),
    expiresAt: new Date(issued + 30 * 86_400_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  both: caller(['voice.knowledge.manage', 'voice.agents.manage']),
  knowledge: caller(['voice.knowledge.manage']),
  agents: caller(['voice.agents.manage']),
  reader: caller(['voice.calls.read']),
  other: caller(['voice.knowledge.manage', 'voice.agents.manage'], OTHER),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

let h: Harness;

function setUp(options: Parameters<typeof harness>[1] = {}) {
  h = harness(database, options);
  return createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: h.clock.now,
    services: servicesFor(database, h),
  });
}

let keys = 0;
function request(method: string, path: string, token: string, body?: unknown): Request {
  keys += 1;
  return new Request(`http://voice.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'idempotency-key': `upl-test-${keys}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type Api = ReturnType<typeof setUp>;
interface Target {
  upload: UploadView;
  put_url: string;
  put_headers: Record<string, string>;
  put_expires_at: string;
}

async function start(api: Api, body: Record<string, unknown>, token = 'both'): Promise<Target> {
  const response = await api.app.request(request('POST', '/v1/uploads', token, body));
  expect(response.status).toBe(201);
  return (await response.json()) as Target;
}

async function complete(api: Api, id: string, token = 'both'): Promise<Response> {
  return api.app.request(request('POST', `/v1/uploads/${id}/complete`, token));
}

/** The browser's PUT through the signed URL (10.9 step 3), with the headers the API gave. */
async function put(target: Target, bytes: Uint8Array, store: FakeBlobStore = h.r2) {
  return store.uploadThroughSignedUrl(target.put_url, bytes, target.put_headers['Content-Type'] ?? '');
}

const PDF = { kind: 'knowledge_document', file_name: 'Price list 2026.pdf', content_type: 'application/pdf' };

describe('POST /v1/uploads (10.9 steps 1-2)', () => {
  it('makes a pending upload and signs a PUT URL for its staging key, fixing the declared type, valid 10 minutes', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    const now = h.clock.now();
    expect(target.upload).toEqual({
      id: target.upload.id,
      kind: 'knowledge_document',
      status: 'pending',
      file_name: 'Price list 2026.pdf',
      content_type: 'application/pdf',
      size_bytes: FILES.pdf.length,
      expires_at: new Date(now.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS).toISOString(),
      created_at: now.toISOString(),
      updated_at: target.upload.updated_at,
    });
    expect(target.upload.id.startsWith('upl_')).toBe(true);
    expect(target.put_headers).toEqual({ 'Content-Type': 'application/pdf' });
    expect(target.put_expires_at).toBe(
      new Date(now.getTime() + UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS * 1000).toISOString(),
    );
    expect(await h.r2.uploadThroughSignedUrl(target.put_url, FILES.pdf, 'text/plain')).toEqual({
      status: 403,
      reason: 'content_type_mismatch',
    });
    expect(await put(target, FILES.pdf)).toEqual({ status: 200 });
    expect(h.r2.keys()).toEqual([uploadStagingKey(ORG, target.upload.id)]);
    expect(target.put_url.includes('Price')).toBe(false);
  });

  it("refuses a wrong type for the kind, an unknown type and a file name whose extension names another type, with 422, making nothing (section 16 'Wrong type')", async () => {
    const api = setUp();
    const refused = [
      { kind: 'greeting', file_name: 'Greeting.pdf', content_type: 'application/pdf', size_bytes: 10 },
      { kind: 'knowledge_document', file_name: 'Hello.wav', content_type: 'audio/wav', size_bytes: 10 },
      { kind: 'knowledge_document', file_name: 'Old.doc', content_type: 'application/msword', size_bytes: 10 },
      { kind: 'knowledge_document', file_name: 'Run.exe', content_type: 'application/octet-stream', size_bytes: 10 },
      { kind: 'knowledge_document', file_name: 'Menu.pdf', content_type: 'text/plain', size_bytes: 10 },
      { kind: 'greeting', file_name: 'Hello.mp3', content_type: 'audio/wav', size_bytes: 10 },
    ];
    for (const body of refused) {
      const response = await api.app.request(request('POST', '/v1/uploads', 'both', body));
      expect(response.status).toBe(422);
      expect(((await response.json()) as { code: string }).code).toBe('invalid_input');
    }
    expect(h.r2.keys()).toEqual([]);
    const listed = await withOrg(database.db, ORG, (tx) => h.uploads.liveKeys(tx));
    expect(listed).toEqual({ stagingKeys: [], folders: [] });
  });

  it("refuses a declared size over the kind's limit with 422 (section 16 'Oversize')", async () => {
    const api = setUp();
    const greeting = { kind: 'greeting', file_name: 'Hello.wav', content_type: 'audio/wav' };
    const over = await api.app.request(
      request('POST', '/v1/uploads', 'both', { ...greeting, size_bytes: UPLOAD_LIMITS.GREETING_MAX_BYTES + 1 }),
    );
    expect(over.status).toBe(422);
    const document = await api.app.request(
      request('POST', '/v1/uploads', 'both', { ...PDF, size_bytes: UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES + 1 }),
    );
    expect(document.status).toBe(422);
    await start(api, { ...greeting, size_bytes: UPLOAD_LIMITS.GREETING_MAX_BYTES });
  });

  it('takes the names browsers give the same types, and signs the bare type', async () => {
    const api = setUp();
    const wav = await start(api, {
      kind: 'greeting',
      file_name: 'Hi.wav',
      content_type: 'Audio/X-WAV',
      size_bytes: 20,
    });
    expect(wav.put_headers).toEqual({ 'Content-Type': 'audio/x-wav' });
    const md = await start(api, {
      kind: 'knowledge_document',
      file_name: 'Hours.md',
      content_type: 'text/markdown; charset=UTF-8',
      size_bytes: 20,
    });
    expect(md.put_headers).toEqual({ 'Content-Type': 'text/markdown' });
  });

  it("needs the kind's own permission: knowledge for documents, agents for greetings (UPLOAD_KIND_PERMISSIONS)", async () => {
    const api = setUp();
    const greeting = { kind: 'greeting', file_name: 'Hello.wav', content_type: 'audio/wav', size_bytes: 10 };
    expect((await api.app.request(request('POST', '/v1/uploads', 'knowledge', greeting))).status).toBe(403);
    expect((await api.app.request(request('POST', '/v1/uploads', 'agents', { ...PDF, size_bytes: 10 }))).status).toBe(
      403,
    );
    expect((await api.app.request(request('POST', '/v1/uploads', 'reader', greeting))).status).toBe(403);
    await start(api, greeting, 'agents');
    const document = await start(api, { ...PDF, size_bytes: 10 }, 'knowledge');
    await put(document, FILES.pdf);
    expect((await complete(api, document.upload.id, 'agents')).status).toBe(403);
    expect((await complete(api, document.upload.id, 'knowledge')).status).toBe(200);
  });
});

describe('POST /v1/uploads/{id}/complete (10.9 step 4)', () => {
  it('checks the real size and first bytes, copies the file to its final key as an attachment with the checked type, deletes the staging object and marks it ready', async () => {
    const api = setUp();
    for (const [type, file, kind, contentType, name] of [
      ['pdf', FILES.pdf, 'knowledge_document', 'application/pdf', 'A.pdf'],
      [
        'docx',
        FILES.docx,
        'knowledge_document',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'B.docx',
      ],
      ['txt', FILES.txt, 'knowledge_document', 'text/plain', 'C.txt'],
      ['md', FILES.md, 'knowledge_document', 'text/x-markdown', 'D.md'],
      ['wav', FILES.wav, 'greeting', 'audio/wave', 'E.wav'],
      ['mp3', FILES.mp3, 'greeting', 'audio/mpeg', 'F.mp3'],
    ] as const) {
      const target = await start(api, { kind, file_name: name, content_type: contentType, size_bytes: 999 });
      await put(target, file);
      h.clock.advance(1_000);
      const response = await complete(api, target.upload.id);
      expect(response.status).toBe(200);
      const upload = (await response.json()) as UploadView;
      const canonical = {
        pdf: 'application/pdf',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        txt: 'text/plain',
        md: 'text/markdown',
        wav: 'audio/wav',
        mp3: 'audio/mpeg',
      }[type];
      expect(upload).toMatchObject({
        id: target.upload.id,
        status: 'ready',
        content_type: canonical,
        size_bytes: file.length,
      });
      const finalKey = uploadFinalKey(ORG, target.upload.id);
      expect(h.r2.bytesOf(finalKey)).toEqual(file);
      expect(h.r2.dispositionOf(finalKey)).toBe('attachment');
      expect((await h.r2.head(finalKey))?.contentType).toBe(canonical);
      expect(h.r2.bytesOf(uploadStagingKey(ORG, target.upload.id))).toBeNull();
      const record = await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id));
      expect(record).toMatchObject({ status: 'ready', checkedType: type, size: file.length, finalKey });
    }
  });

  it('answers a ready upload again as it is, so a retry after a lost answer succeeds', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: 10 });
    await put(target, FILES.pdf);
    const first = await complete(api, target.upload.id);
    const again = await complete(api, target.upload.id);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual(await first.json());
  });

  it("refuses bytes that don't match the declared type with 422, rejects the upload and keeps no file (section 16 'Bytes that don't match')", async () => {
    const api = setUp();
    const cases: Array<[Record<string, unknown>, Uint8Array]> = [
      [{ ...PDF, file_name: 'Notes.pdf' }, FILES.txt],
      [{ kind: 'knowledge_document', file_name: 'Old.docx', content_type: CONTENT_DOCX }, FILES.ole],
      [{ kind: 'knowledge_document', file_name: 'Notes.txt', content_type: 'text/plain' }, FILES.pdf],
      [{ kind: 'knowledge_document', file_name: 'Notes.txt', content_type: 'text/plain' }, FILES.wav],
      [{ kind: 'greeting', file_name: 'Hello.wav', content_type: 'audio/wav' }, FILES.mp3],
      [{ kind: 'greeting', file_name: 'Hello.mp3', content_type: 'audio/mpeg' }, FILES.docx],
    ];
    for (const [body, bytes] of cases) {
      const target = await start(api, { ...body, size_bytes: bytes.length });
      await put(target, bytes);
      const response = await complete(api, target.upload.id);
      expect(response.status).toBe(422);
      const problem = (await response.json()) as { code: string; detail?: string };
      expect(problem.code).toBe('invalid_input');
      expect(JSON.stringify(problem).includes(String(body.file_name))).toBe(false);
      const record = await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id));
      expect(record).toMatchObject({ status: 'rejected', finalKey: null, checkedType: null, size: null });
      expect(h.r2.keys().filter((key) => key.includes(target.upload.id))).toEqual([]);
      expect((await complete(api, target.upload.id)).status).toBe(409);
    }
  });

  it("refuses an empty file and one over the kind's limit by their real size, whatever was declared (section 16 'Oversize')", async () => {
    const api = setUp();
    const empty = await start(api, { ...PDF, size_bytes: 10 });
    await put(empty, new Uint8Array(0));
    const emptyAnswer = await complete(api, empty.upload.id);
    expect(emptyAnswer.status).toBe(422);
    expect(((await emptyAnswer.json()) as { detail: string }).detail).toContain('empty');

    const big = await start(api, {
      kind: 'greeting',
      file_name: 'Long.wav',
      content_type: 'audio/wav',
      size_bytes: 100,
    });
    const bytes = new Uint8Array(UPLOAD_LIMITS.GREETING_MAX_BYTES + 1);
    bytes.set(FILES.wav);
    await put(big, bytes);
    const bigAnswer = await complete(api, big.upload.id);
    expect(bigAnswer.status).toBe(422);
    expect(((await bigAnswer.json()) as { detail: string }).detail).toContain('larger');
    for (const id of [empty.upload.id, big.upload.id]) {
      expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, id))).toMatchObject({ status: 'rejected' });
    }
    expect(h.r2.keys()).toEqual([]);

    const exact = await start(api, {
      kind: 'greeting',
      file_name: 'Max.wav',
      content_type: 'audio/wav',
      size_bytes: 100,
    });
    await put(exact, bytes.subarray(0, UPLOAD_LIMITS.GREETING_MAX_BYTES));
    expect((await complete(api, exact.upload.id)).status).toBe(200);
  });

  it("can't be sent through an expired URL, and completing without a file answers conflict and keeps the upload pending (section 16 'Expired URL')", async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    h.clock.advance(UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS * 1000 + 1_000);
    expect(await put(target, FILES.pdf)).toEqual({ status: 403, reason: 'expired' });
    const response = await complete(api, target.upload.id);
    expect(response.status).toBe(409);
    expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id))).toMatchObject({
      status: 'pending',
    });
  });

  it('refuses a pending upload from its expiresAt on with conflict, even with its file in place (contracts Q181)', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS);
    expect((await complete(api, target.upload.id)).status).toBe(409);
    expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id))).toMatchObject({
      status: 'pending',
    });
  });

  it("answers 404 for another organization's upload and changes nothing of it (section 16 'Completing someone else's upload')", async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    const response = await complete(api, target.upload.id, 'other');
    expect(response.status).toBe(404);
    expect(h.r2.bytesOf(uploadStagingKey(ORG, target.upload.id))).toEqual(FILES.pdf);
    expect(h.r2.keys()).toEqual([uploadStagingKey(ORG, target.upload.id)]);
    expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id))).toMatchObject({
      status: 'pending',
    });
    expect((await complete(api, target.upload.id)).status).toBe(200);
    expect((await complete(api, 'upl_unknown', 'both')).status).toBe(404);
  });

  it("a write through the upload URL after completion never reaches the checked file (section 16 'Write after completion')", async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    expect((await complete(api, target.upload.id)).status).toBe(200);
    const evil = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    expect(await put(target, evil)).toEqual({ status: 200 });
    const finalKey = uploadFinalKey(ORG, target.upload.id);
    expect(h.r2.bytesOf(finalKey)).toEqual(FILES.pdf);
    expect((await h.r2.head(finalKey))?.contentType).toBe('application/pdf');
    // The new staging object is an orphan: no live key covers it, and the lifecycle rule takes it.
    const live = await withOrg(database.db, ORG, (tx) => h.uploads.liveKeys(tx));
    expect(live).toEqual({ stagingKeys: [], folders: [`orgs/${ORG}/files/${target.upload.id}/`] });
    const again = (await (await complete(api, target.upload.id)).json()) as UploadView;
    expect(again).toMatchObject({ status: 'ready', size_bytes: FILES.pdf.length });
    expect(h.r2.bytesOf(finalKey)).toEqual(FILES.pdf);
  });

  it('checks the copy it keeps, not the staging object: a write that lands between the copy and the check changes nothing', async () => {
    // A store whose copy is followed at once by a write through the signed URL, as a racing browser could.
    let swap: Uint8Array | null = null;
    class RacingStore extends FakeBlobStore {
      override async copy(from: string, to: string, meta: Parameters<BlobStore['copy']>[2]): Promise<void> {
        await super.copy(from, to, meta);
        if (swap !== null) this.seed(from, swap, 'application/pdf');
      }
    }
    const clock = new ManualClock();
    const api = setUp({ clock, r2: new RacingStore({ id: 'r2', now: clock.now }) });

    swap = FILES.pdf;
    const bad = await start(api, { ...PDF, size_bytes: 10 });
    await put(bad, FILES.txt);
    expect((await complete(api, bad.upload.id)).status).toBe(422);
    expect(h.r2.bytesOf(uploadFinalKey(ORG, bad.upload.id))).toBeNull();

    swap = FILES.txt;
    const good = await start(api, { ...PDF, size_bytes: 10 });
    await put(good, FILES.pdf);
    expect((await complete(api, good.upload.id)).status).toBe(200);
    expect(h.r2.bytesOf(uploadFinalKey(ORG, good.upload.id))).toEqual(FILES.pdf);
  });

  describe('the storage work runs outside any transaction (review item 31)', () => {
    /** The upload's row as another connection sees it: its status, and whether its lock is free. */
    async function seen(id: string): Promise<{ status: string; locked: boolean }> {
      return database.db.transaction().execute(async (trx) => {
        await sql`set local role none`.execute(trx);
        try {
          const { rows } = await sql<{ status: string }>`
            select status from core.uploads where id = ${id} for update nowait`.execute(trx);
          return { status: rows[0]?.status ?? 'gone', locked: false };
        } catch (error) {
          if ((error as { code?: string }).code !== '55P03') throw error;
          const { rows } = await sql<{ status: string }>`select status from core.uploads where id = ${id}`.execute(trx);
          return { status: rows[0]?.status ?? 'gone', locked: true };
        }
      });
    }

    it('holds no row lock while it copies, and deletes the staging object only once the row says ready', async () => {
      let id = '';
      const during: Array<{ step: string; status: string; locked: boolean }> = [];
      class WatchingStore extends FakeBlobStore {
        override async copy(from: string, to: string, meta: Parameters<BlobStore['copy']>[2]): Promise<void> {
          during.push({ step: 'copy', ...(await seen(id)) });
          await super.copy(from, to, meta);
        }
        override async delete(key: string): Promise<void> {
          if (key.includes('staging')) during.push({ step: 'delete staging', ...(await seen(id)) });
          await super.delete(key);
        }
      }
      const clock = new ManualClock();
      const api = setUp({ clock, r2: new WatchingStore({ id: 'r2', now: clock.now }) });
      const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
      id = target.upload.id;
      await put(target, FILES.pdf);
      expect((await complete(api, id)).status).toBe(200);
      expect(during).toEqual([
        { step: 'copy', status: 'pending', locked: false },
        { step: 'delete staging', status: 'ready', locked: false },
      ]);
    });

    it('the cleanup leaves an upload alone while a complete checks it, even past its expiry', async () => {
      let id = '';
      let cleaned: { deleted: number } | null = null;
      class SlowStore extends FakeBlobStore {
        override async copy(from: string, to: string, meta: Parameters<BlobStore['copy']>[2]): Promise<void> {
          // The upload's 24 hours run out while its file is copied, and the cleanup runs.
          h.clock.advance(2 * 60_000);
          cleaned = await h.uploads.cleanupExpired();
          await super.copy(from, to, meta);
        }
      }
      const clock = new ManualClock();
      const api = setUp({ clock, r2: new SlowStore({ id: 'r2', now: clock.now }) });
      const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
      id = target.upload.id;
      await put(target, FILES.pdf);
      // Completed a minute before its 24 hours are up.
      h.clock.advance(UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS - 60_000);
      const res = await complete(api, id);
      expect(res.status).toBe(200);
      expect(cleaned).toMatchObject({ deleted: 0 });
      expect(await seen(id)).toEqual({ status: 'ready', locked: false });
    });

    it('a failure while it checks ends its claim: the upload stays pending and completes on a retry at once', async () => {
      const api = setUp();
      const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
      await put(target, FILES.pdf);
      h.r2.failNext('unavailable', { method: 'head' });
      expect((await complete(api, target.upload.id)).status).toBeGreaterThanOrEqual(500);
      expect(await seen(target.upload.id)).toEqual({ status: 'pending', locked: false });
      expect((await complete(api, target.upload.id)).status).toBe(200);
    });
  });

  it('of two completes at once, both answer the same ready upload and the file is checked and copied once', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    const [first, second] = await Promise.all([complete(api, target.upload.id), complete(api, target.upload.id)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await first.json()).toEqual(await second.json());
    expect(h.r2.keys()).toEqual([uploadFinalKey(ORG, target.upload.id)]);
  });

  it('completes in the store that signed the URL after storage fails over to the other store (7.1: reads try both)', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    h.lookup.switchTo('storage', 's3', { by: 'auto', reason: 'test' });
    h.clock.advance(60_000);
    expect((await complete(api, target.upload.id)).status).toBe(200);
    expect(h.r2.bytesOf(uploadFinalKey(ORG, target.upload.id))).toEqual(FILES.pdf);
    expect(h.s3.keys()).toEqual([]);
    const next = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    expect(await put(next, FILES.pdf, h.s3)).toEqual({ status: 200 });
  });

  it('keeps the upload pending when storage fails, so the client can complete it again', async () => {
    const api = setUp();
    const target = await start(api, { ...PDF, size_bytes: FILES.pdf.length });
    await put(target, FILES.pdf);
    h.r2.failNext('unavailable', { method: 'copy' });
    const failed = await complete(api, target.upload.id);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(await withOrg(database.db, ORG, (tx) => h.uploads.get(tx, target.upload.id))).toMatchObject({
      status: 'pending',
    });
    expect((await complete(api, target.upload.id)).status).toBe(200);
  });

  it('never writes the file name in a log line or an object key (contracts Q183)', async () => {
    const { logger, lines } = memoryLogger();
    const api = setUp({ logger });
    const name = 'Secret-plan-Zebra.pdf';
    const ok = await start(api, { ...PDF, file_name: name, size_bytes: FILES.pdf.length });
    await put(ok, FILES.pdf);
    await complete(api, ok.upload.id);
    const bad = await start(api, { ...PDF, file_name: name, size_bytes: FILES.pdf.length });
    await put(bad, FILES.txt);
    await complete(api, bad.upload.id);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.includes('Zebra')).toBe(false);
    for (const key of h.r2.keys()) expect(key.includes('Zebra')).toBe(false);
  });
});

const CONTENT_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
