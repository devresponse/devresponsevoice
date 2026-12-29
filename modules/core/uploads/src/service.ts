// Uploads (W1-UPL; design 8 `uploads`, 10.4 "Uploads", 10.9 "Signed uploads", 7.7, 12; contracts
// src/domains/uploads.ts). `Uploads` is the contracts' UploadService (get, attach, release, liveKeys),
// which other domains reach as `domain(services, 'uploads')`, plus what this package's own routes and
// cleanup job do: create an upload and sign its PUT URL, complete it, and delete expired ones.
//
// /complete claims the upload in a short transaction that holds its row lock, does the storage work
// outside any transaction, and marks the row in another short one (review item 31). The claim is a
// lease (core.uploads.checking_until): another complete waits for it to end and answers what it found,
// and the cleanup skips the upload until it ends, so two completes of one upload, or a complete and
// the cleanup, never interleave (QUESTIONS.md Q7):
//   1. Refuse an expired pending upload (contracts Q181); claim it.
//   2. Refuse one whose file hasn't arrived, and an empty or oversized staging object by its real
//      size, without copying it.
//   3. Copy the staging object to the final key, which no signed URL can write, with the declared
//      type's content type and `Content-Disposition: attachment` (Q88).
//   4. Check the copy, not the staging object: its real size and its first bytes. The signed PUT URL
//      still works until it expires, so a write through it after step 3 can only change the staging
//      object, never the file that was checked and is kept (section 16).
//   5. Mark the upload ready, or, if the copy failed a check, delete the copy and mark it rejected;
//      either ends the lease. A failure before this ends the lease too, leaving the upload pending.
//   6. Once that has committed, delete the staging object; a failed delete is logged and left to the
//      R2 lifecycle rule.
//
// The cleanup deletes rows before objects (contracts Q179): one statement deletes the expired,
// unattached rows, waiting for an attach or a complete in progress and skipping an upload whose attach
// commits; it commits; then it deletes their objects. An object whose delete fails stays an orphan for
// the drift job (final keys) or the lifecycle rule (staging keys).
//
// The file name is the user's own words: it goes only in the row and the API's answers, never in a
// log line, an object key or an error message (contracts Q183).

import {
  type AdapterLookup,
  type AttachedUpload,
  type BlobStore,
  BlobTooLargeError,
  DomainError,
  type OrgId,
  type OrgTransaction,
  UPLOAD_LIMITS,
  type UploadFileType,
  type UploadId,
  type UploadKind,
  type UploadLiveKeys,
  type UploadRecord,
  type UploadService,
  type UploadStatus,
  uploadFinalKey,
  uploadFolder,
  uploadStagingKey,
} from '@devresponse/voice-contracts';
import { type Logger, newId } from '@devresponse/voice-core';
import {
  type AnyTransaction,
  inModule,
  type ModuleTransaction,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { bytesShow, SNIFF_BYTES, sniff } from './sniff.ts';
import { bareContentType, CONTENT_TYPE_OF, declaredFileType, extensionAgrees, kindTakes, maxBytesOf } from './types.ts';

/**
 * Runs `work` as the core module, which owns `core.uploads` (db/README.md, "Rules"). Other modules
 * call the UploadService with their own transaction, often from inside their own `inModule`; the
 * nested call runs as core and then gives the transaction back.
 */
function core<T>(tx: AnyTransaction, work: (db: ModuleTransaction<'core'>) => Promise<T>): Promise<T> {
  return inModule(tx, 'core', work);
}

/** A `core.uploads` row as the queries read it. */
interface Row {
  id: string;
  org_id: string;
  kind: string;
  file_name: string;
  declared_type: string;
  declared_size_bytes: string | number;
  checked_type: string | null;
  size_bytes: string | number | null;
  staging_key: string;
  final_key: string | null;
  storage_id: string;
  status: string;
  checking_until: Date | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

/** What `POST /v1/uploads` takes (10.9 step 1). */
export interface CreateUploadInput {
  kind: UploadKind;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

/** What `POST /v1/uploads` answers: the upload and where to send the file (10.9 step 2). */
export interface CreatedUpload {
  upload: UploadView;
  putUrl: string;
  putHeaders: Record<string, string>;
  putExpiresAt: Date;
}

/** An upload as the API shows it (the catalog's `Upload`). */
export interface UploadView {
  id: string;
  kind: UploadKind;
  status: UploadStatus;
  file_name: string;
  /** Declared at creation; the checked type's content type once ready. */
  content_type: string;
  /** Declared at creation; the real size once ready. */
  size_bytes: number;
  /** Null once attached: an attached upload never expires. */
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Why /complete refused a file. Codes only: they go in logs and problem messages. */
export type RejectionReason = 'empty' | 'too_large' | 'type_mismatch';

/** What /complete did. */
export type CompleteOutcome =
  | { outcome: 'ready'; upload: UploadView }
  | { outcome: 'rejected'; upload: UploadView; reason: RejectionReason };

const REJECTION_MESSAGES: Readonly<Record<RejectionReason, string>> = {
  empty: 'The uploaded file is empty. Start a new upload with the file.',
  too_large:
    'The uploaded file is larger than its kind allows (documents 25 MB, greetings 5 MB). Start a new upload with a smaller file.',
  type_mismatch:
    "The uploaded file's bytes don't match its declared type. Start a new upload, declaring the file's real type.",
};

/** The message a refused /complete answers with: what to do next, never the file name. */
export function rejectionMessage(reason: RejectionReason): string {
  return REJECTION_MESSAGES[reason];
}

/** What one run of the cleanup did. */
export interface CleanupResult {
  /** Rows deleted. */
  deleted: number;
  /** Objects whose delete failed, left as orphans for the drift job or the lifecycle rule. */
  failedObjects: number;
}

export interface UploadsOptions {
  /** The Voice database (`Services.db`). */
  db: Kysely<VoiceDatabase>;
  /** The adapter lookup (`Services.adapters`): the object stores. */
  adapters: AdapterLookup;
  logger: Logger;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
}

/** Rows the cleanup deletes per statement. */
export const CLEANUP_BATCH = 500;

/** How long a complete's claim on an upload lasts while it checks the file outside a transaction. */
export const CHECK_LEASE_MS = 5 * 60_000;
/** How often, and how many times, a complete that finds another one checking looks again. */
const CHECK_WAIT_MS = 100;
const CHECK_WAITS = CHECK_LEASE_MS / CHECK_WAIT_MS;

export class Uploads implements UploadService {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #adapters: AdapterLookup;
  readonly #logger: Logger;
  readonly #now: () => Date;

  constructor(options: UploadsOptions) {
    this.#db = options.db;
    this.#adapters = options.adapters;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
  }

  readonly #sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  // The contracts' UploadService ------------------------------------------------------------------

  async get(tx: OrgTransaction, id: UploadId): Promise<UploadRecord | null> {
    const row = await core(tx, (db) =>
      db.selectFrom('core.uploads').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    return row === undefined ? null : toRecord(row);
  }

  async attach<K extends UploadKind>(tx: OrgTransaction, id: UploadId, kind: K): Promise<AttachedUpload<K>> {
    checkKind(kind);
    return core(tx, (db) => this.#attach(db, id, kind));
  }

  async #attach<K extends UploadKind>(
    db: ModuleTransaction<'core'>,
    id: UploadId,
    kind: K,
  ): Promise<AttachedUpload<K>> {
    // One conditional update: it waits for another attach of the row and re-reads it after that
    // commits, so exactly one succeeds. No statement fails on a refusal, so the caller's transaction
    // stays usable (contracts Q185, Q190).
    const updated = await db
      .updateTable('core.uploads')
      .set({ status: 'attached' })
      .where('id', '=', id)
      .where('kind', '=', kind)
      .where('status', '=', 'ready')
      .where('expires_at', '>', this.#now())
      .returningAll()
      .executeTakeFirst();
    if (updated !== undefined) return toRecord(updated) as AttachedUpload<K>;
    const row = await db.selectFrom('core.uploads').select(['kind', 'status']).where('id', '=', id).executeTakeFirst();
    if (row === undefined) {
      throw new DomainError('not_found', `No upload ${id}. Start a new upload with the file.`);
    }
    if (row.kind !== kind) {
      throw new DomainError('invalid_input', `Upload ${id} is not a ${kind} upload. Use an upload of that kind.`);
    }
    if (row.status === 'pending') {
      throw new DomainError('conflict', `Upload ${id} isn't complete yet. Complete it, then use it.`);
    }
    if (row.status === 'attached') {
      throw new DomainError('conflict', `Upload ${id} is already in use. Start a new upload with the file.`);
    }
    if (row.status === 'rejected') {
      throw new DomainError('conflict', `Upload ${id} was refused. Start a new upload with the file.`);
    }
    throw new DomainError('conflict', `Upload ${id} has expired. Start a new upload with the file.`);
  }

  async release(tx: OrgTransaction, id: UploadId, kind: UploadKind): Promise<boolean> {
    checkKind(kind);
    const deleted = await core(tx, (db) =>
      db
        .deleteFrom('core.uploads')
        .where('id', '=', id)
        .where('kind', '=', kind)
        .where('status', '=', 'attached')
        .returning('id')
        .executeTakeFirst(),
    );
    return deleted !== undefined;
  }

  async liveKeys(tx: OrgTransaction): Promise<UploadLiveKeys> {
    const rows = await core(tx, (db) =>
      db
        .selectFrom('core.uploads')
        .select(['id', 'org_id', 'status', 'staging_key'])
        .where('status', 'in', ['pending', 'ready', 'attached'])
        .execute(),
    );
    const stagingKeys: string[] = [];
    const folders: string[] = [];
    for (const row of rows) {
      if (row.status === 'pending') stagingKeys.push(row.staging_key);
      else folders.push(uploadFolder(row.org_id, row.id));
    }
    return { stagingKeys, folders };
  }

  // POST /v1/uploads (10.9 steps 1-2) ----------------------------------------------------------------

  /**
   * Checks the kind's types and size limit, makes the row and signs a PUT URL for its staging key in
   * the active store, fixing the declared content type, for UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS. The
   * row and the signature happen in one transaction: a store that can't sign leaves no row.
   */
  async create(orgId: OrgId, input: CreateUploadInput): Promise<CreatedUpload> {
    checkKind(input.kind);
    const type = declaredFileType(input.contentType);
    if (type === null || !kindTakes(input.kind, type)) {
      throw new DomainError(
        'invalid_input',
        input.kind === 'greeting'
          ? 'A greeting is a WAV or MP3 file (content_type audio/wav or audio/mpeg).'
          : 'A knowledge document is a PDF, DOCX, TXT or MD file (content_type application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document, text/plain or text/markdown).',
      );
    }
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
      throw new DomainError('invalid_input', 'size_bytes is the file size in bytes, at least 1.');
    }
    if (input.sizeBytes > maxBytesOf(input.kind)) {
      throw new DomainError(
        'invalid_input',
        input.kind === 'greeting' ? 'A greeting is at most 5 MB.' : 'A knowledge document is at most 25 MB.',
      );
    }
    const fileName = input.fileName.trim();
    if (fileName.length === 0) throw new DomainError('invalid_input', 'file_name is the name of the file.');
    if (!extensionAgrees(fileName, type)) {
      throw new DomainError(
        'invalid_input',
        "The file name's extension doesn't match content_type. Declare the file's real type.",
      );
    }
    const contentType = bareContentType(input.contentType);
    const store = this.#adapters.adapterFor('storage');
    const id = newId('upload');
    const now = this.#now();
    const stagingKey = uploadStagingKey(orgId, id);
    return withOrg(this.#db, orgId, async (tx) => {
      const row = await core(tx, (db) =>
        db
          .insertInto('core.uploads')
          .values({
            id,
            org_id: orgId,
            kind: input.kind,
            file_name: fileName,
            declared_type: contentType,
            declared_size_bytes: String(input.sizeBytes),
            staging_key: stagingKey,
            storage_id: store.id,
            status: 'pending',
            created_at: now,
            expires_at: new Date(now.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      );
      const putUrl = await store.signPut(stagingKey, contentType, UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS);
      this.#logger.info('upload started', { org_id: orgId, upload_id: id, kind: input.kind, storage: store.id });
      return {
        upload: toView(row),
        putUrl,
        putHeaders: { 'Content-Type': contentType },
        putExpiresAt: new Date(now.getTime() + UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS * 1000),
      };
    });
  }

  // POST /v1/uploads/{id}/complete (10.9 step 4) -------------------------------------------------------

  /**
   * Checks the uploaded file and marks the upload ready or rejected (this file's header). `mayUse`
   * says whether the caller may manage uploads of a kind (UPLOAD_KIND_PERMISSIONS); one that may not
   * is refused with not_allowed. A ready or attached upload is answered as it is, so a retry after a
   * lost answer succeeds; a rejected one is refused with conflict (QUESTIONS.md Q8). A complete that
   * finds another one checking the file waits for it and answers what it found.
   */
  async complete(orgId: OrgId, id: string, mayUse: (kind: UploadKind) => boolean): Promise<CompleteOutcome> {
    for (let wait = 0; ; wait += 1) {
      const claim = await withOrg(this.#db, orgId, (tx) => core(tx, (db) => this.#claim(db, id, mayUse)));
      if (claim.kind === 'answered') return claim.outcome;
      if (claim.kind === 'claimed') return this.#check(orgId, claim.row, claim.until);
      if (wait >= CHECK_WAITS) {
        throw new DomainError('conflict', `Upload ${id} is still being checked. Try again shortly.`);
      }
      await this.#sleep(CHECK_WAIT_MS);
    }
  }

  /**
   * Step 1, in a short transaction holding the row's lock: the refusals, then the lease that keeps
   * another complete and the cleanup off the upload while its file is checked outside any transaction.
   */
  async #claim(
    db: ModuleTransaction<'core'>,
    id: string,
    mayUse: (kind: UploadKind) => boolean,
  ): Promise<
    { kind: 'answered'; outcome: CompleteOutcome } | { kind: 'claimed'; row: Row; until: Date } | { kind: 'busy' }
  > {
    const row = await db.selectFrom('core.uploads').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (row === undefined) throw new DomainError('not_found', `No upload ${id}.`);
    const kind = row.kind as UploadKind;
    if (!mayUse(kind)) {
      throw new DomainError('not_allowed', `Completing a ${kind} upload needs ${permissionHint(kind)}.`);
    }
    if (row.status === 'ready' || row.status === 'attached') {
      return { kind: 'answered', outcome: { outcome: 'ready', upload: toView(row) } };
    }
    if (row.status === 'rejected') {
      throw new DomainError('conflict', `Upload ${id} was refused. Start a new upload with the file.`);
    }
    const now = this.#now();
    if (row.checking_until !== null && row.checking_until.getTime() > now.getTime()) return { kind: 'busy' };
    if (now.getTime() >= row.expires_at.getTime()) {
      throw new DomainError('conflict', `Upload ${id} has expired. Start a new upload with the file.`);
    }
    const until = new Date(now.getTime() + CHECK_LEASE_MS);
    await db.updateTable('core.uploads').set({ checking_until: until }).where('id', '=', id).execute();
    return { kind: 'claimed', row, until };
  }

  /**
   * Steps 2 to 6 for a claimed upload: the storage work outside any transaction, the row marked in a
   * short one that ends the lease, and the staging object deleted only after that commits. A failure
   * on the way ends the lease, so the upload stays pending and the client can complete it again.
   */
  async #check(orgId: OrgId, row: Row, until: Date): Promise<CompleteOutcome> {
    try {
      const store = this.#store(row.storage_id);
      const staged = await store.head(row.staging_key);
      if (staged === null) {
        throw new DomainError(
          'conflict',
          `No file has arrived for upload ${row.id}. Send it with the PUT URL, then complete the upload.`,
        );
      }
      const declared = declaredFileType(row.declared_type);
      if (declared === null) throw new Error(`upload ${row.id} has a declared type this build doesn't take`);
      const kind = row.kind as UploadKind;
      const limit = maxBytesOf(kind);
      const early = staged.size <= 0 ? 'empty' : staged.size > limit ? 'too_large' : null;
      if (early !== null) return await this.#reject(orgId, row, until, store, early, false);

      const finalKey = uploadFinalKey(orgId, row.id);
      await store.copy(row.staging_key, finalKey, {
        contentType: CONTENT_TYPE_OF[declared],
        disposition: 'attachment',
      });
      const reason = await this.#checkCopy(store, finalKey, declared, limit);
      if (reason !== null) return await this.#reject(orgId, row, until, store, reason, true);
      const kept = await store.head(finalKey);
      if (kept === null) throw new Error(`upload ${row.id}: the checked copy disappeared`);
      const ready = await this.#finish(orgId, row.id, until, {
        status: 'ready',
        checked_type: declared,
        size_bytes: String(kept.size),
        final_key: finalKey,
      });
      if (ready === null) {
        // Its lease ran out and the cleanup took the row: the copy is no one's.
        await this.#deleteQuietly(store, finalKey, row);
        throw new DomainError('conflict', `Upload ${row.id} has expired. Start a new upload with the file.`);
      }
      await this.#deleteQuietly(store, row.staging_key, row);
      this.#logger.info('upload ready', { org_id: orgId, upload_id: row.id, kind, type: declared, size: kept.size });
      return { outcome: 'ready', upload: toView(ready) };
    } catch (error) {
      await this.#release(orgId, row, until);
      throw error;
    }
  }

  /**
   * Marks the claimed upload, ending its lease, in a short transaction. Null when the lease is no
   * longer this complete's (it ran out and the row was deleted or claimed again).
   */
  async #finish(
    orgId: OrgId,
    id: string,
    until: Date,
    set:
      | { status: 'ready'; checked_type: UploadFileType; size_bytes: string; final_key: string }
      | { status: 'rejected' },
  ): Promise<Row | null> {
    const row = await withOrg(this.#db, orgId, (tx) =>
      core(tx, (db) =>
        db
          .updateTable('core.uploads')
          .set({ ...set, checking_until: null })
          .where('id', '=', id)
          .where('status', '=', 'pending')
          .where('checking_until', '=', until)
          .returningAll()
          .executeTakeFirst(),
      ),
    );
    return row ?? null;
  }

  /** Ends this complete's lease after a failure, leaving the upload pending. A failure here is logged. */
  async #release(orgId: OrgId, row: Row, until: Date): Promise<void> {
    try {
      await withOrg(this.#db, orgId, (tx) =>
        core(tx, (db) =>
          db
            .updateTable('core.uploads')
            .set({ checking_until: null })
            .where('id', '=', row.id)
            .where('checking_until', '=', until)
            .execute(),
        ),
      );
    } catch (error) {
      this.#logger.warn('upload check lease not ended; it runs out by itself', {
        org_id: row.org_id,
        upload_id: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /** The reason the kept copy fails the checks, or null when it passes: its real size, then its first bytes. */
  async #checkCopy(
    store: BlobStore,
    key: string,
    declared: UploadFileType,
    limit: number,
  ): Promise<RejectionReason | null> {
    const copy = await store.head(key);
    if (copy === null) throw new Error('the copy at the final key is missing');
    if (copy.size <= 0) return 'empty';
    if (copy.size > limit) return 'too_large';
    const first = await readFirstBytes(store, key, SNIFF_BYTES);
    if (first.length === 0) return 'empty';
    return bytesShow(declared, sniff(first, copy.size > first.length)) ? null : 'type_mismatch';
  }

  async #reject(
    orgId: OrgId,
    row: Row,
    until: Date,
    store: BlobStore,
    reason: RejectionReason,
    copied: boolean,
  ): Promise<CompleteOutcome> {
    // The refused copy goes before the row is marked: a delete that fails throws, the lease ends and
    // the upload stays pending, so the client can complete it again.
    if (copied) await store.delete(uploadFinalKey(row.org_id, row.id));
    const rejected = await this.#finish(orgId, row.id, until, { status: 'rejected' });
    if (rejected === null) {
      throw new DomainError('conflict', `Upload ${row.id} has expired. Start a new upload with the file.`);
    }
    await this.#deleteQuietly(store, row.staging_key, row);
    this.#logger.info('upload rejected', { org_id: row.org_id, upload_id: row.id, kind: row.kind, reason });
    return { outcome: 'rejected', upload: toView(rejected), reason };
  }

  /** Deletes an object whose loss only leaves an orphan, logging a failure instead of throwing. */
  async #deleteQuietly(store: BlobStore, key: string, row: Pick<Row, 'org_id' | 'id'>): Promise<boolean> {
    try {
      await store.delete(key);
      return true;
    } catch (error) {
      this.#logger.warn('upload object not deleted; left for the cleanup', {
        org_id: row.org_id,
        upload_id: row.id,
        storage: store.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
  }

  /** The store an upload's objects are in: the one that signed its PUT URL (QUESTIONS.md Q3). */
  #store(storageId: string): BlobStore {
    const store = this.#adapters.adapter('storage', storageId);
    if (store === null) throw new Error(`no storage adapter ${storageId} is coded in this build`);
    return store;
  }

  // The 24-hour cleanup (10.9; contracts Q179) ---------------------------------------------------------

  /**
   * Deletes every upload that isn't attached and whose `expiresAt` has come, rows before objects, in
   * batches of CLEANUP_BATCH: each batch's rows are deleted and committed, then their staging and
   * final objects are deleted from the store that holds them. `signal` stops it between batches.
   */
  async cleanupExpired(options: { signal?: AbortSignal; batch?: number } = {}): Promise<CleanupResult> {
    const batch = options.batch ?? CLEANUP_BATCH;
    const result: CleanupResult = { deleted: 0, failedObjects: 0 };
    for (;;) {
      options.signal?.throwIfAborted();
      const now = this.#now();
      const gone = await withPlatform(this.#db, async (tx) => {
        // The outer condition is checked again after any row lock is released, so an attach that
        // commits first keeps its upload (contracts Q179).
        const { rows } = await core(tx, (db) =>
          sql<Pick<Row, 'id' | 'org_id' | 'staging_key' | 'storage_id'>>`
          DELETE FROM core.uploads
          WHERE id IN (
            SELECT id FROM core.uploads
            WHERE status <> 'attached' AND expires_at <= ${now}
              AND (checking_until IS NULL OR checking_until <= ${now})
            ORDER BY expires_at
            LIMIT ${batch}
          )
          AND status <> 'attached' AND expires_at <= ${now}
          AND (checking_until IS NULL OR checking_until <= ${now})
          RETURNING id, org_id, staging_key, storage_id`.execute(db),
        );
        return rows;
      });
      for (const row of gone) {
        const store = this.#adapters.adapter('storage', row.storage_id);
        if (store === null) {
          result.failedObjects += 2;
          continue;
        }
        for (const key of [row.staging_key, uploadFinalKey(row.org_id, row.id)]) {
          if (!(await this.#deleteQuietly(store, key, row))) result.failedObjects += 1;
        }
      }
      result.deleted += gone.length;
      if (gone.length < batch) break;
    }
    if (result.deleted > 0 || result.failedObjects > 0) {
      this.#logger.info('expired uploads deleted', { count: result.deleted, failed_objects: result.failedObjects });
    }
    return result;
  }

  // The organization purge (contracts Q192) -------------------------------------------------------------

  /**
   * Deletes every upload of the organization, in every status, in its transaction, and answers what the
   * purge must delete from storage: each upload's staging key and folder, by store. For the
   * organization purge (7.7 "Organization purge"), whose owner deletes the objects after the commit.
   */
  async purge(
    tx: OrgTransaction,
  ): Promise<{ deleted: number; objects: Array<{ storageId: string; stagingKey: string; folder: string }> }> {
    const rows = await core(tx, (db) =>
      db.deleteFrom('core.uploads').returning(['id', 'org_id', 'staging_key', 'storage_id']).execute(),
    );
    return {
      deleted: rows.length,
      objects: rows.map((row) => ({
        storageId: row.storage_id,
        stagingKey: row.staging_key,
        folder: uploadFolder(row.org_id, row.id),
      })),
    };
  }
}

// Helpers ---------------------------------------------------------------------------------------------

/** A caller's bug, not a refusal (contracts Q188): a kind outside UPLOAD_KINDS. */
function checkKind(kind: string): void {
  if (kind !== 'knowledge_document' && kind !== 'greeting') {
    throw new TypeError(`not an upload kind: ${JSON.stringify(kind)}`);
  }
}

function permissionHint(kind: UploadKind): string {
  return kind === 'greeting' ? 'voice.agents.manage' : 'voice.knowledge.manage';
}

function toNumber(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

function toRecord(row: Row): UploadRecord {
  return {
    id: row.id,
    kind: row.kind as UploadKind,
    status: row.status as UploadStatus,
    fileName: row.file_name,
    stagingKey: row.staging_key,
    finalKey: row.final_key,
    checkedType: row.checked_type as UploadFileType | null,
    size: row.size_bytes === null ? null : toNumber(row.size_bytes),
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
  };
}

/** An upload as the API shows it (the catalog's `Upload`). */
export function toView(row: Row): UploadView {
  const checked = row.checked_type as UploadFileType | null;
  return {
    id: row.id,
    kind: row.kind as UploadKind,
    status: row.status as UploadStatus,
    file_name: row.file_name,
    content_type: checked === null ? row.declared_type : CONTENT_TYPE_OF[checked],
    size_bytes: row.size_bytes === null ? toNumber(row.declared_size_bytes) : toNumber(row.size_bytes),
    expires_at: row.status === 'attached' ? null : row.expires_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * The first `count` bytes of an object, or fewer when it is shorter. Reads through `get` with a cap,
 * so a large file is never read whole; the cap's BlobTooLargeError only says there is more.
 */
async function readFirstBytes(store: BlobStore, key: string, count: number): Promise<Uint8Array> {
  const stream = await store.get(key, count);
  if (stream === null) throw new Error('the copy at the final key is missing');
  const reader = stream.getReader();
  const out = new Uint8Array(count);
  let length = 0;
  try {
    while (length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, count - length);
      out.set(value.subarray(0, take), length);
      length += take;
    }
  } catch (error) {
    if (!(error instanceof BlobTooLargeError)) throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return out.slice(0, length);
}
