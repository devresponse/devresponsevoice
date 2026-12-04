// An in-memory UploadService (W1-UPL; 8 `uploads`; 10.9 "Signed uploads"; domains/uploads.ts) for the
// tests of W1-KNOW and W1-API, which attach uploads by `upload_id` and release them, and of W1-KNOW's
// storage reconciler, which reads the live keys (7.7 "Orphans"). Uploads are seeded as W1-UPL's own
// routes leave them, in any status. Deterministic: IDs come from a counter (`upl_1`, `upl_2`…) and
// times from the clock it is given, which stands still at 2026-01-01T00:00:00Z when it is given none,
// never reading the system clock (README "Fakes"). Uploads are kept per organization (`tx.orgId`), so
// another organization's upload doesn't exist for a transaction (12).

import type { OrgId, OrgTransaction, UploadId } from '../common.ts';
import { UPLOAD_LIMITS } from '../constants.ts';
import { type UploadKind, UploadKindSchema, type UploadStatus, UploadStatusSchema } from '../documents.ts';
import { DomainError } from '../domains/errors.ts';
import {
  type AttachedUpload,
  type UploadFileType,
  type UploadLiveKeys,
  type UploadRecord,
  type UploadService,
  uploadFinalKey,
  uploadFolder,
  uploadStagingKey,
} from '../domains/uploads.ts';
import { ExtractableTypeSchema } from '../vendors/document-extractor.ts';
import { GreetingTypeSchema } from '../vendors/greeting-converter.ts';

/** Where the fake's clock stands when it is given none, as the other fakes' clocks do. */
const FAKE_UPLOADS_EPOCH_MS = Date.UTC(2026, 0, 1);

/** What FakeUploadService takes. */
export interface FakeUploadServiceOptions {
  /**
   * Stamps each upload it seeds (`createdAt`, and `expiresAt` from it), and tells attach whether an
   * upload's `expiresAt` has come. Default: stands still at 2026-01-01T00:00:00Z, never reading the
   * system clock (README "Fakes").
   */
  now?: () => Date;
}

/**
 * An upload for `FakeUploadService.seedUpload`, as W1-UPL's routes leave it (10.9 steps 1-5). Absent
 * fields take the defaults named.
 */
export interface FakeUploadSeed {
  kind: UploadKind;
  /** The file name `POST /v1/uploads` was given (10.4); never blank. */
  fileName: string;
  /**
   * Default `pending`: `POST /v1/uploads` made it. `ready` or `rejected`: `/complete` then checked it.
   * `attached`: a document or an agent then took it, as `attach` does.
   */
  status?: UploadStatus;
  /**
   * What the bytes showed at `/complete`, one of the kind's types (UploadFileTypes): for `ready` and
   * `attached` only.
   */
  checkedType?: UploadFileType;
  /**
   * The real size `/complete` read, from 1 byte to the kind's limit (UPLOAD_LIMITS): for `ready` and
   * `attached` only.
   */
  size?: number;
  /** Default: now, by the fake's clock. `expiresAt` is always UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS later. */
  createdAt?: Date;
  /** Default: the next free `upl_N`. Give one to match an upload ID a test or another fake already holds. */
  id?: UploadId;
}

/** An upload as the fake keeps it. */
interface FakeRow {
  record: UploadRecord;
  /** Deleted by `release`: gone for every reader, and kept only so `rollback` can bring it back. */
  released: boolean;
  /** Counts the changes attach and release made to it that stand, so `rollback` sees another's. */
  version: number;
}

/** One change attach or release made to a row: the row as it was before, and the version it left. */
interface FakeChange {
  row: FakeRow;
  record: UploadRecord;
  released: boolean;
  versionBefore: number;
  versionAfter: number;
}

/** Each kind's size limit (10.9 step 2). */
const MAX_BYTES: Readonly<Record<UploadKind, number>> = {
  knowledge_document: UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES,
  greeting: UPLOAD_LIMITS.GREETING_MAX_BYTES,
};

/** Why an upload that isn't ready can't be attached: what to do next, never its file name. */
const NOT_READY: Readonly<Record<Exclude<UploadStatus, 'ready'>, string>> = {
  pending: "That upload isn't complete yet. Complete it with POST /v1/uploads/{id}/complete, then attach it.",
  rejected: 'That upload was refused when it was completed. Upload the file again.',
  attached: 'That upload is already attached. Upload the file again to use it a second time.',
};

/**
 * UploadService in memory (W1-UPL). Follows domains/uploads.ts:
 * - get answers the organization's upload as stored, in any status, or null;
 * - attach checks, in this order, that the organization has the upload (`not_found`), that it is of the
 *   kind asked for (`invalid_input`), and that it is `ready` with its `expiresAt` still to come by the
 *   clock (`conflict`); then it marks the upload `attached`, changing nothing else, and answers it. It
 *   does its work without awaiting, so of two attaches at once exactly one succeeds. A refusal changes
 *   nothing;
 * - release deletes an attached upload of the kind given, file name and all, and answers true; otherwise
 *   it changes nothing and answers false. The fake keeps no objects, so like the service it never deletes
 *   one;
 * - liveKeys answers the staging key of each pending upload and the folder of each ready or attached
 *   upload, in the order they were seeded, whatever the clock says: only seeding, attach and release
 *   change it.
 *
 * What attach and release change is applied at once and undone by `rollback(tx)`, which a test's
 * transaction driver calls when the transaction's work throws, as the database would undo it. The fake
 * has no row locks, so a transaction sees what another changed before that one commits; a rollback
 * that would undo a change another transaction has built on throws instead (`rollback`).
 *
 * A caller's bug throws a TypeError instead of a refusal: a kind that isn't an upload kind (8
 * `uploads.kind`), or a transaction without an organization. No input names an organization (the
 * transaction does), so none can disagree with the transaction (QUESTIONS.md Q24).
 *
 * Test controls: `seedUpload`, `uploadsOf`, `rollback`.
 */
export class FakeUploadService implements UploadService {
  readonly #now: () => Date;
  #nextId = 1;
  /** Every upload ID in use, in any organization: IDs are unique, as `uploads.id` is (10.4 "Format"). */
  readonly #ids = new Set<UploadId>();
  /** Each organization's uploads, in the order they were seeded, released ones included. */
  readonly #byOrg = new Map<OrgId, FakeRow[]>();
  /** What each transaction handle changed, oldest first, until `rollback`. */
  readonly #changes = new WeakMap<OrgTransaction, FakeChange[]>();

  constructor(options: FakeUploadServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_UPLOADS_EPOCH_MS));
  }

  async get(tx: OrgTransaction, id: UploadId): Promise<UploadRecord | null> {
    const row = this.#find(orgOf(tx), id);
    return row === undefined ? null : structuredClone(row.record);
  }

  async attach<K extends UploadKind>(tx: OrgTransaction, id: UploadId, kind: K): Promise<AttachedUpload<K>> {
    checkKind(kind);
    const row = this.#find(orgOf(tx), id);
    if (row === undefined) {
      throw new DomainError('not_found', 'No upload has that ID. Upload the file with POST /v1/uploads first.');
    }
    const upload = row.record;
    if (upload.kind !== kind) {
      throw new DomainError(
        'invalid_input',
        `That upload is a ${upload.kind} upload, and this needs a ${kind} upload. Upload the file again as a ${kind}.`,
      );
    }
    if (upload.status !== 'ready') throw new DomainError('conflict', NOT_READY[upload.status]);
    if (this.#now().getTime() >= upload.expiresAt.getTime()) {
      throw new DomainError('conflict', 'That upload expired before it was attached. Upload the file again.');
    }
    this.#change(tx, row, () => {
      upload.status = 'attached';
    });
    return structuredClone(upload) as AttachedUpload<K>;
  }

  async release(tx: OrgTransaction, id: UploadId, kind: UploadKind): Promise<boolean> {
    checkKind(kind);
    const row = this.#find(orgOf(tx), id);
    if (row === undefined || row.record.kind !== kind || row.record.status !== 'attached') return false;
    this.#change(tx, row, () => {
      row.released = true;
    });
    return true;
  }

  async liveKeys(tx: OrgTransaction): Promise<UploadLiveKeys> {
    const orgId = orgOf(tx);
    const live: UploadLiveKeys = { stagingKeys: [], folders: [] };
    for (const { record, released } of this.#byOrg.get(orgId) ?? []) {
      if (released) continue;
      if (record.status === 'pending') live.stagingKeys.push(record.stagingKey);
      if (record.status === 'ready' || record.status === 'attached') live.folders.push(uploadFolder(orgId, record.id));
    }
    return live;
  }

  /**
   * Test control: stores an upload of the organization as W1-UPL's routes leave it (FakeUploadSeed), with
   * its keys under the organization (10.9 steps 2 and 4) and `expiresAt` UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS
   * after `createdAt`, and answers it. Throws a TypeError for a seed those routes could never leave: a
   * kind or status that doesn't exist, a blank file name, a ready or attached upload without both its
   * checked type and size, a checked type or size on a pending or rejected one, a type of the other
   * kind, a size of 0 or over the kind's limit, an invalid `createdAt`, or an organization or upload ID
   * that isn't 1 to 128 letters, digits, `_` or `-` (uploadStagingKey); and an Error for an ID any
   * organization uses.
   */
  seedUpload(orgId: OrgId, seed: FakeUploadSeed): UploadRecord {
    checkKind(seed.kind);
    const status = seed.status ?? 'pending';
    if (!UploadStatusSchema.safeParse(status).success) throw new TypeError(`not an upload status: ${String(status)}`);
    if (typeof seed.fileName !== 'string' || seed.fileName.trim().length === 0) {
      throw new TypeError('an upload has the file name POST /v1/uploads was given (10.4), never a blank one');
    }
    const finished = status === 'ready' || status === 'attached';
    if (!finished && (seed.checkedType !== undefined || seed.size !== undefined)) {
      throw new TypeError(`a ${status} upload has no checked type or size: /complete never accepted it (10.9 step 4)`);
    }
    if (finished && (seed.checkedType === undefined || seed.size === undefined)) {
      throw new TypeError(`a ${status} upload has the checked type and size /complete found (10.9 step 4)`);
    }
    if (seed.checkedType !== undefined && !isTypeOfKind(seed.kind, seed.checkedType)) {
      throw new TypeError(`${seed.checkedType} isn't a type a ${seed.kind} upload may have (10.9 step 2)`);
    }
    if (
      seed.size !== undefined &&
      (!Number.isInteger(seed.size) || seed.size < 1 || seed.size > MAX_BYTES[seed.kind])
    ) {
      throw new TypeError(
        `a ${seed.kind} upload is from 1 to ${MAX_BYTES[seed.kind]} bytes (10.9 step 4): ${seed.size}`,
      );
    }
    const createdAt = new Date((seed.createdAt ?? this.#now()).getTime());
    if (Number.isNaN(createdAt.getTime())) throw new TypeError('an upload is made at a valid time');
    const id = seed.id ?? this.#freeId();
    const stagingKey = uploadStagingKey(orgId, id);
    if (this.#ids.has(id)) throw new Error(`upload ${id} already exists`);
    this.#ids.add(id);
    const record: UploadRecord = {
      id,
      kind: seed.kind,
      status,
      fileName: seed.fileName,
      stagingKey,
      finalKey: finished ? uploadFinalKey(orgId, id) : null,
      checkedType: seed.checkedType ?? null,
      size: seed.size ?? null,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS),
    };
    this.#rows(orgId).push({ record, released: false, version: 0 });
    return structuredClone(record);
  }

  /**
   * Test control: the organization's uploads as they stand, in the order they were seeded, released ones
   * left out: the rows a database would hold if every transaction not rolled back had committed. Copies.
   */
  uploadsOf(orgId: OrgId): UploadRecord[] {
    return (this.#byOrg.get(orgId) ?? []).filter((row) => !row.released).map((row) => structuredClone(row.record));
  }

  /**
   * Test control: undoes what `attach` and `release` changed through this transaction handle, newest
   * first, as rolling the transaction back would: an upload it attached is ready again, and one it
   * released is back as it was. Seeds are never undone. Answers how many changes it undid; a second
   * call answers 0. A handle's changes are kept until it is rolled back, so give each transaction its
   * own handle, as fakeOrgTransaction does.
   *
   * The fake has no row locks: where the database would make a second transaction wait, the fake lets
   * it change an upload this one changed. Undoing this one's change would then wipe out the other's, a
   * state no database reaches, so when another transaction has changed one of its uploads since, and
   * hasn't been rolled back, it throws an Error naming the upload and changes nothing.
   */
  rollback(tx: OrgTransaction): number {
    const changes = [...(this.#changes.get(tx) ?? [])].reverse();
    const versions = new Map<FakeRow, number>();
    for (const change of changes) {
      if ((versions.get(change.row) ?? change.row.version) !== change.versionAfter) {
        throw new Error(
          `upload ${change.row.record.id} was changed by another transaction after this one changed it, so the fake can't roll this one back: it has no row locks to make that transaction wait`,
        );
      }
      versions.set(change.row, change.versionBefore);
    }
    this.#changes.delete(tx);
    for (const change of changes) {
      change.row.record = change.record;
      change.row.released = change.released;
      change.row.version = change.versionBefore;
    }
    return changes.length;
  }

  /** The organization's upload with that ID, unless released. */
  #find(orgId: OrgId, id: UploadId): FakeRow | undefined {
    return this.#byOrg.get(orgId)?.find((row) => row.record.id === id && !row.released);
  }

  /** Makes one change to the row through this transaction, keeping the row as it was for `rollback`. */
  #change(tx: OrgTransaction, row: FakeRow, apply: () => void): void {
    const before = { record: structuredClone(row.record), released: row.released, versionBefore: row.version };
    apply();
    row.version += 1;
    let changes = this.#changes.get(tx);
    if (changes === undefined) {
      changes = [];
      this.#changes.set(tx, changes);
    }
    changes.push({ row, ...before, versionAfter: row.version });
  }

  /** The next `upl_N` no organization uses, not taken yet. */
  #freeId(): UploadId {
    while (this.#ids.has(`upl_${this.#nextId}`)) this.#nextId += 1;
    return `upl_${this.#nextId}`;
  }

  #rows(orgId: OrgId): FakeRow[] {
    let rows = this.#byOrg.get(orgId);
    if (rows === undefined) {
      rows = [];
      this.#byOrg.set(orgId, rows);
    }
    return rows;
  }
}

/** The organization a transaction runs as. One without an organization is a caller's bug (12). */
function orgOf(tx: OrgTransaction): OrgId {
  if (typeof tx.orgId !== 'string' || tx.orgId.length === 0) {
    throw new TypeError('uploads are read and changed in a transaction as their organization (12): this one has none');
  }
  return tx.orgId;
}

/** A kind outside UPLOAD_KINDS is a caller's bug, never a refusal: callers pass one of the two literals. */
function checkKind(kind: UploadKind): void {
  if (!UploadKindSchema.safeParse(kind).success)
    throw new TypeError(`not an upload kind (8 uploads.kind): ${String(kind)}`);
}

/** Whether `type` is one a `kind` upload's bytes may show (UploadFileTypes; 10.9 step 2). */
function isTypeOfKind(kind: UploadKind, type: UploadFileType): boolean {
  const schema = kind === 'greeting' ? GreetingTypeSchema : ExtractableTypeSchema;
  return schema.safeParse(type).success;
}
