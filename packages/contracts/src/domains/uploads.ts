// Uploads (8 `uploads`; 10.4 "Uploads"; 10.9 "Signed uploads"; 7.7 "Orphans"; 12 "Uploads and
// downloads"), owned by W1-UPL (20.2 `uploads/`; 20.5 W1-UPL), as other domains reach them (AGENTS.md
// rule 3). A file goes from the browser straight to object storage, and W1-UPL's own routes take it in:
// `POST /v1/uploads` makes the row and signs a PUT URL for its staging key (10.9 steps 1-3), and
// `POST /v1/uploads/{id}/complete` checks the real size and the first bytes, copies the file to its
// final key and marks the upload ready (step 4). Those two routes and W1-UPL's 24-hour cleanup are not
// part of this interface: no other domain calls them, so the suite's driver seeds uploads as they leave
// them. What other domains need is here:
// - `attach`: W1-KNOW's `POST /v1/knowledge/documents`, and W1-API's `POST /v1/agents` and
//   `PATCH /v1/agents/{id}` when they set a greeting recording, take an upload by `upload_id`, each in
//   its own transaction (10.4 "Knowledge", "Agents"; 10.9 step 5).
// - `liveKeys`: W1-KNOW's daily drift job compares each organization's stored objects with `kb_docs`
//   and `uploads` (7.6 "Drift"; 7.7 "Orphans"). An attached greeting has no `kb_docs` row, so only this
//   read keeps the storage reconciler from deleting an agent's greeting.
// - `release`: what happens when a document or an agent is deleted (below).
// - `uploadStagingKey`, `uploadFolder` and `uploadFinalKey`: the keys of 10.9 steps 2 and 4, and
//   `greetingClipKey`: where a recorded greeting's converted clips go, in its upload's folder (Q256).
//
// Rows go before objects. Whoever deletes an upload deletes its row in a transaction, and its objects
// only after that commits, so they never go while the row stands and a rollback never loses them:
// - `release` deletes the row in its caller's transaction; the objects go later (below).
// - W1-UPL's cleanup takes an upload whose `expiresAt` has come (10.9: "deleted after 24 hours") only
//   by deleting its row under a condition that excludes attached uploads, such as `DELETE FROM uploads
//   WHERE id = $1 AND status <> 'attached' AND expires_at <= now() RETURNING staging_key, final_key`,
//   which waits for an attach in progress and skips the upload when that attach commits. It commits the
//   delete, and only then deletes the objects of the rows it deleted. So an attach that commits always
//   keeps its row and its file (QUESTIONS.md Q179).
//
// Deletion, the reading this contract takes (7.7 "Deletion"; QUESTIONS.md Q178, Q182):
// - The objects. An upload's folder, `orgs/{org}/files/{upload}/` (`uploadFolder`), holds its original
//   and the files made from it. A document's file prefix (8 `kb_docs`) is its upload's folder, which
//   W1-KNOW sets with `uploadFolder`, so deletion step 4, which deletes that prefix in R2 and S3
//   "whatever the upload record says", takes the original with the extracted text and OCR output. A
//   greeting's folder goes once no document or upload owns it: the drift job deletes such objects (7.6
//   "Drift"; `liveKeys`).
// - The row. Kept, it would hold the file name past the purge, which 7.7 never allows (the tombstone
//   keeps IDs only, and deletion records never hold a file name), and it would keep the folder live for
//   the reconciler forever. So whoever lets the upload go releases it, and its row is deleted: W1-KNOW
//   in the transaction that accepts the document's deletion (step 1), W1-API in the one that deletes the
//   agent or replaces or removes its greeting recording.

import type { OrgId, OrgTransaction, UploadId } from '../common.ts';
import type { UploadKind, UploadStatus } from '../documents.ts';
import type { ExtractableType } from '../vendors/document-extractor.ts';
import type { GreetingType } from '../vendors/greeting-converter.ts';
import type { FixtureFormat } from '../vendors/voice-engine.ts';

/**
 * The types an upload's bytes may show, by kind (10.9 step 2: "documents: PDF, DOCX, TXT, MD up to 25
 * MB; greetings: WAV or MP3 up to 5 MB"; 7.7 "File checks": the bytes decide the type). They are the
 * types the parser takes, so a caller passes an upload's checked type on unchanged: a document's to
 * DocumentExtractor.extract, a greeting's to GreetingConverter.convert.
 */
export interface UploadFileTypes {
  knowledge_document: ExtractableType;
  greeting: GreetingType;
}

/** The type an upload's bytes showed at `/complete`, of either kind. */
export type UploadFileType = UploadFileTypes[UploadKind];

/**
 * An `uploads` row (8), in process. `finalKey`, `checkedType` and `size` are set together, by
 * `/complete`: on a `ready` or `attached` upload, never on a `pending` or `rejected` one.
 */
export interface UploadRecord {
  id: UploadId;
  kind: UploadKind;
  status: UploadStatus;
  /**
   * The file name `POST /v1/uploads` was given (10.4 "Uploads"), such as a document's first title. The
   * user's own words: never in an event, a log line, an object key, a problem+json message or a
   * deletion record (7.7 "Thin payloads", "Deletion").
   */
  fileName: string;
  /** Where the signed PUT URL writes: `staging/{org}/{upload}` (10.9 step 2; `uploadStagingKey`). */
  stagingKey: string;
  /**
   * Where `/complete` copied the checked file, a key no signed URL can write:
   * `orgs/{org}/files/{upload}/original`, in the upload's folder (10.9 step 4; `uploadFinalKey`). Null
   * while `pending` and when `rejected`: no file was ever put there.
   */
  finalKey: string | null;
  /**
   * The type the bytes showed at `/complete` (10.9 step 4); the final object is stored and served as an
   * attachment with it (10.9 "Downloads"). One of the kind's types (UploadFileTypes). Null while
   * `pending` and when `rejected`.
   */
  checkedType: UploadFileType | null;
  /**
   * The real size in bytes `/complete` read (10.9 step 4), never the size declared to
   * `POST /v1/uploads`: never 0, and at most the kind's limit (UPLOAD_LIMITS). Null while `pending` and
   * when `rejected`.
   */
  size: number | null;
  /** When `POST /v1/uploads` made it (10.9 step 2). */
  createdAt: Date;
  /**
   * When the 24-hour cleanup may delete the upload, unless it is attached:
   * UPLOAD_LIMITS.UNATTACHED_EXPIRY_MS after `createdAt` (10.9: "Uploads never finished, and uploads
   * finished but never attached, are deleted after 24 hours"). From then on `attach` refuses it, whether
   * or not the cleanup has run. Attaching leaves it as it was, and an attached upload never expires: the
   * cleanup skips it (rows go before objects, in this file's header).
   */
  expiresAt: Date;
}

/** An upload `attach` answers: attached, of the kind asked for, with its checked file in place. */
export interface AttachedUpload<K extends UploadKind = UploadKind> extends UploadRecord {
  kind: K;
  status: 'attached';
  finalKey: string;
  checkedType: UploadFileTypes[K];
  size: number;
}

/**
 * What the organization's uploads keep in object storage (`UploadService.liveKeys`), which the storage
 * reconciler must never take for orphans. Each list holds an entry once, in no set order.
 */
export interface UploadLiveKeys {
  /**
   * The staging key of each `pending` upload, `staging/{org}/{upload}` (`uploadStagingKey`), matched
   * exactly: its file may be on its way, or waiting for `/complete`. These lie outside the organization's
   * file prefix the drift job lists (7.7 "Orphans"), so they guard only a sweep of the staging prefix,
   * where W1-UPL's cleanup and the R2 lifecycle rule take what is left (10.9).
   */
  stagingKeys: string[];
  /**
   * The folder of each `ready` or `attached` upload, `orgs/{org}/files/{upload}/` (`uploadFolder`),
   * matched as a prefix: every object whose key starts with it is the upload's, its original and the
   * files its owner made from it, such as a document's extracted text and OCR output or a greeting's
   * converted clips.
   */
  folders: string[];
}

/**
 * Uploads as other domains need them (W1-UPL). Every method runs in the organization's transaction and
 * sees only its uploads: another organization's upload doesn't exist for it (12). Only `attach` reads
 * the clock: the service's, against `expiresAt`.
 */
export interface UploadService {
  /**
   * The upload as it stands, in any status, or null when the organization has none with that ID:
   * unknown, another organization's, released, or deleted by the cleanup. An upload past its
   * `expiresAt` is answered until the cleanup deletes it. Refuses nothing. Called by W1-KNOW and W1-API
   * to read an upload they hold by ID, such as the file name and size of an agent's greeting.
   */
  get(tx: OrgTransaction, id: UploadId): Promise<UploadRecord | null>;

  /**
   * Marks a ready upload of `kind` attached, in the caller's transaction, and answers it, so it is
   * attached exactly once and the 24-hour cleanup leaves it alone (10.9 step 5; rows go before objects,
   * in this file's header). This is the only way an upload becomes attached. Nothing else of the upload
   * changes. Of attaches of one upload at once, exactly one succeeds (the implementation locks the row
   * or updates it conditionally), and when the caller's transaction rolls back the upload is ready again.
   *
   * Refuses with, checked in this order, changing nothing and leaving the caller's transaction usable
   * (no failed statement aborts it), so the caller may go on in it and commit it (QUESTIONS.md Q185):
   * - `not_found`: the organization has no upload with that ID (unknown, another organization's,
   *   released, or deleted by the cleanup).
   * - `invalid_input`: the upload is of the other kind, whatever its status: a document is made only
   *   from a `knowledge_document` upload, and a greeting only from a `greeting` upload.
   * - `conflict`: the upload isn't ready: `pending` (`/complete` hasn't checked it yet), `rejected`, or
   *   already `attached`; or it is ready but its `expiresAt` has come, so the cleanup may be deleting it.
   *   A pending upload is completed first (`POST /v1/uploads/{id}/complete`) and then attached; in the
   *   other cases the user uploads the file again.
   *
   * A caller attaches only an upload it doesn't hold yet. An agent saved again with the greeting it
   * already has doesn't call it: W1-API compares the request's `upload_id` with the agent's current one,
   * since attaching the same upload again is refused with conflict.
   *
   * Called by W1-KNOW's `POST /v1/knowledge/documents` with `knowledge_document`, in the transaction that
   * makes the document and queues its processing (7.7 "Lifecycle"), and by W1-API's `POST /v1/agents`
   * and `PATCH /v1/agents/{id}` with `greeting`, in the transaction that creates or updates the agent
   * with that recording and queues its conversion (10.4 "Agents"; 10.9 step 5).
   */
  attach<K extends UploadKind>(tx: OrgTransaction, id: UploadId, kind: K): Promise<AttachedUpload<K>>;

  /**
   * Gives up an attached upload of `kind` for good, in the caller's transaction: its row is deleted, and
   * the file name with it, so from that commit no `uploads` row holds the upload's ID, `get` answers
   * null, `attach` refuses it with not_found and `liveKeys` leaves its folder out. The objects are never
   * deleted here, even when the caller's transaction commits: a transaction can roll back and a deleted
   * object can't come back, and the objects go another way. A document's go with its file prefix (7.7
   * "Deletion" step 4), and a greeting's, which no document or upload owns any more, with the drift
   * job's next run (7.6 "Drift"). When the caller's transaction rolls back, the row is back, file name
   * and all, and the upload is attached again. Of releases of one upload at once, exactly one answers
   * true (the implementation deletes the row conditionally, such as
   * `DELETE FROM uploads WHERE id = $1 AND kind = $2 AND status = 'attached'`, or locks it first).
   *
   * Answers true when it released the upload, and false when there was nothing to release, changing
   * nothing: no upload with that ID (unknown, another organization's, already released), one of the
   * other kind, or one that isn't attached. So a deletion never stops on an upload already gone, and a
   * step that runs twice is safe (7.7 "Deletion": "Every step can safely run twice"). Refuses nothing.
   *
   * Called by W1-KNOW in the transaction that accepts a document's deletion, the one that sets it to
   * `deleting` and writes its `deletions` row (7.7 "Deletion" step 1), so the row and its file name go
   * at that commit, before step 4 deletes the document's file prefix, which keeps the files from the
   * drift job until then. And by W1-API in the transaction that deletes an agent, or replaces or removes
   * its greeting recording (10.4 "Agents").
   */
  release(tx: OrgTransaction, id: UploadId, kind: UploadKind): Promise<boolean>;

  /**
   * What the organization's uploads keep in object storage, which the storage reconciler must never
   * take for orphans (7.7 "Orphans"; 7.6 "Drift": it deletes "objects that no document or upload
   * owns"): the staging key of each `pending` upload, and the folder of each `ready` or `attached` one
   * (UploadLiveKeys). An upload's entry stays until its row is deleted, by `release` or by W1-UPL's
   * cleanup, which deletes the row before the objects (this file's header). Expiry alone changes
   * nothing: work that started before an upload's `expiresAt`, a `/complete` copying its file or an
   * attach, may still commit. Never anything of a `rejected` upload, nor the staging key of a finished
   * one: a write through the old URL after `/complete` only leaves an orphan (10.9 step 4). Both lists
   * are empty when the organization has no live upload. Refuses nothing.
   *
   * Called by W1-KNOW's daily drift job, in a transaction as each organization in turn, before it
   * deletes the objects older than the longest processing time plus the staging window that neither
   * `kb_docs` nor this read accounts for (7.7 "Orphans").
   */
  liveKeys(tx: OrgTransaction): Promise<UploadLiveKeys>;
}

/**
 * An upload's staging key, where its signed PUT URL writes: `staging/{org}/{upload}` (10.9 step 2).
 * Every key includes the organization's ID (12). Throws a TypeError for an ID that isn't 1 to 128
 * letters, digits, `_` or `-`, as a kit organization's UUID and a Voice ID such as `upl_…` are: a `/`,
 * a `\`, a `.` or `..` segment or a `%` escape could name a key under another prefix once the key is
 * in a URL.
 */
export function uploadStagingKey(orgId: OrgId, id: UploadId): string {
  return `staging/${keySegment(orgId)}/${keySegment(id)}`;
}

/**
 * An upload's folder, `orgs/{org}/files/{upload}/`, under the organization's file prefix that the drift
 * job lists (7.7 "Orphans"): its final key and the files made from it. It ends in `/`, so as a prefix it
 * never covers another upload's folder (`…/upl_1/` isn't a prefix of `…/upl_10/`). A document's file
 * prefix (8 `kb_docs`) is its upload's folder. Throws a TypeError as `uploadStagingKey` does.
 */
export function uploadFolder(orgId: OrgId, id: UploadId): string {
  return `orgs/${keySegment(orgId)}/files/${keySegment(id)}/`;
}

/**
 * An upload's final key, where `/complete` copies the checked file and no signed URL can write:
 * `orgs/{org}/files/{upload}/original`, in its folder (10.9 step 4). Throws a TypeError as
 * `uploadStagingKey` does.
 */
export function uploadFinalKey(orgId: OrgId, id: UploadId): string {
  return `${uploadFolder(orgId, id)}original`;
}

/** The extension a clip of each fixture content type is stored with (`greetingClipKey`). */
const CLIP_EXTENSION: Readonly<Record<FixtureFormat['contentType'], string>> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
};

/**
 * Where a recorded greeting's clip in `format` is stored, in its upload's folder:
 * `orgs/{org}/files/{upload}/clip-{rate}-{channels}.{wav|mp3}` (10.9 step 5; QUESTIONS.md Q256). W1-API's
 * conversion job writes one for each clip format among the engines that play clips; call setup reads
 * the active engine's to sign `GreetingPlan.fixtureUrl`, and a missing clip means the engine speaks the
 * greeting's text (Q201). In the folder, the drift job keeps it while the upload is live and it goes
 * with the folder (Q182). Throws a TypeError as `uploadStagingKey` does.
 */
export function greetingClipKey(orgId: OrgId, id: UploadId, format: FixtureFormat): string {
  return `${uploadFolder(orgId, id)}clip-${format.sampleRateHz}-${format.channels}.${CLIP_EXTENSION[format.contentType]}`;
}

/** What an ID in an object key may hold (uploadStagingKey). */
const KEY_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/** One segment of an object key: an ID of 1 to 128 letters, digits, `_` or `-`. */
function keySegment(id: string): string {
  if (typeof id !== 'string' || !KEY_SEGMENT.test(id)) {
    throw new TypeError(`an ID in an object key is 1 to 128 letters, digits, "_" or "-": ${JSON.stringify(id)}`);
  }
  return id;
}
