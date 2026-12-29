// Knowledge documents as the API and the events show them (7.7 "Lifecycle", "Thin payloads"; 8
// `knowledge.docs`), and the reads and writes every route and job shares. A document whose purge is
// verified keeps a tombstone row with IDs only (7.7 step 5) and is gone for every reader here.

import {
  type DocCounts,
  type DocError,
  DocErrorSchema,
  type DocStage,
  type DocStatus,
  DomainError,
  type EventSink,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { emit } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { kdb, scoped } from './db.ts';
import type { DocsTable } from './tables.ts';

export type DocRow = Selectable<DocsTable> & {
  /** `created_at` to the microsecond, for paging (JavaScript dates keep milliseconds). */
  position: string;
};

const DOC_COLUMNS = [
  'id',
  'org_id',
  'upload_id',
  'title',
  'type',
  'file_prefix',
  'status',
  'stage',
  'progress',
  'attempts',
  'error',
  'warnings',
  'page_count',
  'ocr_page_count',
  'chunk_count',
  'purged_at',
  'parse_kills',
  'progress_event_at',
  'version',
  'created_at',
  'updated_at',
] as const;

const POSITION = sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position');

export function docs(tx: OrgTransaction) {
  return kdb(tx);
}

/** The documents a reader can see: every one but the tombstones of verified purges. */
function visible(tx: OrgTransaction) {
  return docs(tx)
    .selectFrom('knowledge.docs')
    .select([...DOC_COLUMNS, POSITION])
    .where('purged_at', 'is', null);
}

/** The document, or null when the organization has none by that ID (or only its tombstone). */
export async function findDocument(tx: OrgTransaction, id: string, lock = false): Promise<DocRow | null> {
  let query = visible(tx).where('id', '=', id);
  if (lock) query = query.forUpdate();
  return ((await query.executeTakeFirst()) as DocRow | undefined) ?? null;
}

export async function requireDocument(tx: OrgTransaction, id: string, lock = false): Promise<DocRow> {
  const row = await findDocument(tx, id, lock);
  if (row === null) throw new DomainError('not_found', 'This organization has no knowledge document with that ID.');
  return row;
}

export interface DocPage {
  items: DocRow[];
  next: { at: string; id: string } | null;
}

/** A page of documents, newest first, by creation time then ID. */
export async function pageDocuments(
  tx: OrgTransaction,
  options: { limit: number; status?: DocStatus | undefined; after?: { at: string; id: string } | null },
): Promise<DocPage> {
  let query = visible(tx);
  if (options.status !== undefined) query = query.where('status', '=', options.status);
  if (options.after) {
    const { at, id } = options.after;
    query = query.where(sql<boolean>`(created_at, id) < (${at}::timestamptz, ${id})`);
  }
  const rows = (await query
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(options.limit + 1)
    .execute()) as DocRow[];
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return { items, next: rows.length > options.limit && last ? { at: last.position, id: last.id } : null };
}

/** How many documents are in each status, whatever the filter (10.4). */
export async function statusCounts(tx: OrgTransaction): Promise<Record<DocStatus, number>> {
  const rows = await docs(tx)
    .selectFrom('knowledge.docs')
    .select(['status', sql<string>`count(*)`.as('n')])
    .where('purged_at', 'is', null)
    .groupBy('status')
    .execute();
  const counts: Record<DocStatus, number> = { queued: 0, processing: 0, ready: 0, failed: 0, deleting: 0 };
  for (const row of rows) counts[row.status as DocStatus] = Number(row.n);
  return counts;
}

/** The stored error, checked: a row the schema refuses reads as no error rather than breaking a read. */
export function errorOf(row: Pick<DocRow, 'error'>): DocError | null {
  if (row.error === null || row.error === undefined) return null;
  const parsed = DocErrorSchema.safeParse(row.error);
  return parsed.success ? parsed.data : null;
}

export function countsOf(row: Pick<DocRow, 'page_count' | 'ocr_page_count' | 'chunk_count'>): DocCounts {
  return { pages: row.page_count, ocr_pages: row.ocr_page_count, chunks: row.chunk_count };
}

function warningsOf(row: Pick<DocRow, 'warnings'>): string[] {
  return Array.isArray(row.warnings) ? row.warnings.filter((w): w is string => typeof w === 'string') : [];
}

/** The document as `KnowledgeDocument` (10.4). Stage and progress only while processing (Q37). */
export function documentJson(row: DocRow) {
  const processing = row.status === 'processing';
  return {
    id: row.id,
    upload_id: row.upload_id,
    title: row.title ?? '',
    type: row.type,
    status: row.status,
    stage: processing ? (row.stage ?? 'extracting') : null,
    progress: processing ? row.progress : null,
    error: errorOf(row),
    warnings: warningsOf(row),
    counts: countsOf(row),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** The thin payload every `knowledge_document.*` event but `.deleted` carries (7.7; contracts Q37). */
export function documentState(row: DocRow) {
  const processing = row.status === 'processing';
  return {
    document_id: row.id,
    status: row.status,
    stage: processing ? ((row.stage ?? 'extracting') as DocStage) : null,
    progress: processing ? row.progress : null,
    attempts: row.attempts,
    counts: countsOf(row),
    error: errorOf(row),
  };
}

type DocEventType =
  | 'knowledge_document.created'
  | 'knowledge_document.progress'
  | 'knowledge_document.ready'
  | 'knowledge_document.failed'
  | 'knowledge_document.updated';

/** The document's events that change it for other modules: every one but `progress`. */
const UPDATING: ReadonlySet<DocEventType> = new Set([
  'knowledge_document.created',
  'knowledge_document.ready',
  'knowledge_document.failed',
  'knowledge_document.updated',
]);

/**
 * Emits the document's event in the transaction that changed its row, after the change (7.7 "Order"),
 * as the knowledge module: the public event through the event sink, and, for a change other than
 * progress, the module's own knowledge.doc.updated.v1. The event's status rule is the catalog's:
 * `created` queued, `progress` processing, and so on.
 */
export async function emitDocument(
  events: EventSink<OrgTransaction>,
  tx: OrgTransaction,
  type: DocEventType,
  row: DocRow,
): Promise<void> {
  await scoped(tx, async () => {
    // The catalog checks each type's statuses at emit; the union here keeps one call site.
    await events.emit(tx, { type, data: documentState(row) } as Parameters<EventSink<OrgTransaction>['emit']>[1]);
    if (UPDATING.has(type)) await emitDocUpdated(tx, row);
  });
}

/**
 * knowledge.doc.updated.v1 (baseline header): the document as it stands, IDs and state only, with the
 * row's version, so a consumer drops an older one. `purged` once its deletion is verified.
 */
export async function emitDocUpdated(tx: OrgTransaction, row: DocRow, purged = false): Promise<void> {
  await scoped(tx, () =>
    emit(tx, {
      type: 'knowledge.doc.updated.v1',
      aggregateType: 'doc',
      aggregateId: row.id,
      aggregateVersion: row.version,
      payload: { ...documentState(row), upload_id: row.upload_id, type: row.type, purged },
    }),
  );
}

/** Updates the document's row and answers it as it now stands. */
export async function updateDocument(
  tx: OrgTransaction,
  id: string,
  set: Partial<{
    status: DocStatus;
    stage: DocStage | null;
    progress: number | null;
    attempts: number;
    error: DocError | null;
    warnings: string[];
    page_count: number | null;
    ocr_page_count: number | null;
    chunk_count: number | null;
    parse_kills: number;
    progress_event_at: Date | null;
    title: string;
  }>,
): Promise<DocRow> {
  const { error, warnings, ...rest } = set;
  const values: Record<string, unknown> = { ...rest };
  if (error !== undefined) values.error = error === null ? null : JSON.stringify(error);
  if (warnings !== undefined) values.warnings = JSON.stringify(warnings);
  const row = await docs(tx)
    .updateTable('knowledge.docs')
    .set(values)
    .where('id', '=', id)
    .returning([...DOC_COLUMNS, POSITION])
    .executeTakeFirstOrThrow();
  return row as DocRow;
}
