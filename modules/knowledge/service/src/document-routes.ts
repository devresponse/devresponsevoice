// The knowledge document endpoints (design 10.4 "Knowledge"; 7.7): create from an upload, list with
// counts per status, read, read the extracted text, download the original, reprocess after a
// retryable failure, and search as the agent does. Delete is in deletion-routes.ts.

import {
  answerSignedUrl,
  type createRouter,
  domain,
  encodeCursor,
  files,
  type Services,
  services,
  signedUrlExpiry,
} from '@devresponse/voice-api-kit';
import {
  DomainError,
  KNOWLEDGE_SEARCH,
  type OrgTransaction,
  storesThatMayHold,
  UPLOAD_LIMITS,
  uploadFinalKey,
  uploadFolder,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { sql } from 'kysely';
import { kdb, withKnowledge } from './db.ts';
import {
  type DocRow,
  docs,
  documentJson,
  emitDocument,
  errorOf,
  pageDocuments,
  requireDocument,
  statusCounts,
  updateDocument,
} from './documents.ts';
import { extractedText, loadExtraction } from './extraction-file.ts';
import { pageAfter } from './fact-routes.ts';
import { processDocumentJob } from './jobs.ts';
import { KnowledgeSearch } from './search.ts';

type Router = ReturnType<typeof createRouter>;

/** The catalog's limit on a title (`text(200)`), in code points. */
const TITLE_MAX = 200;

function titleOf(fileName: string): string {
  const points = Array.from(fileName.trim());
  const title = points.slice(0, TITLE_MAX).join('');
  return title === '' ? 'Untitled document' : title;
}

/** The document, refused as gone while its deletion runs: its files are on their way out (QUESTIONS.md Q17). */
async function servedDocument(tx: OrgTransaction, id: string): Promise<DocRow> {
  const row = await requireDocument(tx, id);
  if (row.status === 'deleting') {
    throw new DomainError('not_found', 'This document is being deleted.');
  }
  return row;
}

const MB = 1_000_000;

/**
 * Refuses the document when the files the organization keeps, this one among them, are more than its
 * tier stores (`plan_required`). Documents over the limit after a downgrade stay, and stay searchable.
 */
async function checkRoom(s: Services, tx: OrgTransaction): Promise<void> {
  // Two documents added at once count one after the other.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`knowledge.storage:${tx.orgId}`}, 0))`.execute(kdb(tx));
  const { bytes } = await kdb(tx)
    .selectFrom('core.uploads')
    .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('size_bytes'), sql<string>`'0'`).as('bytes'))
    .where('kind', '=', 'knowledge_document')
    .where('status', '=', 'attached')
    .executeTakeFirstOrThrow();
  await domain(s, 'limits').requireRoom(tx, 'knowledge_mb', Math.ceil(Number(bytes) / MB));
}

export function registerDocumentRoutes(routes: Router): void {
  routes.openapi(files.createKnowledgeDocument, async (c) => {
    const body = c.req.valid('json');
    const s = services(c);
    const orgId = c.get('orgId');
    const row = await withKnowledge(s.db, orgId, async (tx) => {
      // Attach, create and queue in one transaction: the job exists only once the document does (7.7).
      const upload = await domain(s, 'uploads').attach(tx, body.upload_id, 'knowledge_document');
      await checkRoom(s, tx);
      const created = (await docs(tx)
        .insertInto('knowledge.docs')
        .values({
          id: newId('document', s.now().getTime()),
          org_id: orgId,
          upload_id: upload.id,
          title: body.title ?? titleOf(upload.fileName),
          type: upload.checkedType,
          file_prefix: uploadFolder(orgId, upload.id),
          status: 'queued',
        })
        .returning('id')
        .executeTakeFirstOrThrow()) as { id: string };
      const queued = await requireDocument(tx, created.id);
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.created', queued);
      await s.jobs.send(processDocumentJob, { orgId, documentId: queued.id }, { tx, singletonKey: queued.id });
      return queued;
    });
    return c.json(documentJson(row), 201);
  });

  routes.openapi(files.listKnowledgeDocuments, async (c) => {
    const query = c.req.valid('query');
    const after = pageAfter(query.cursor);
    const { db } = services(c);
    const { page, counts } = await withKnowledge(db, c.get('orgId'), async (tx) => ({
      page: await pageDocuments(tx, {
        limit: query.limit,
        status: query.status,
        after: after === undefined ? null : { at: after.position, id: after.id },
      }),
      counts: await statusCounts(tx),
    }));
    return c.json(
      {
        items: page.items.map(documentJson),
        next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at, id: page.next.id }),
        counts,
      },
      200,
    );
  });

  routes.openapi(files.getKnowledgeDocument, async (c) => {
    const { id } = c.req.valid('param');
    const { db } = services(c);
    return c.json(documentJson(await withKnowledge(db, c.get('orgId'), (tx) => requireDocument(tx, id))), 200);
  });

  routes.openapi(files.getKnowledgeDocumentText, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const row = await withKnowledge(s.db, c.get('orgId'), (tx) => servedDocument(tx, id));
    const file = row.file_prefix === null ? null : await loadExtraction(s, row.file_prefix);
    if (file === null) {
      throw new DomainError('conflict', "This document's text hasn't been extracted yet. Try again once it is ready.");
    }
    c.header('cache-control', 'no-store');
    return c.text(extractedText(file), 200, { 'content-type': 'text/plain; charset=utf-8' });
  });

  routes.openapi(files.getKnowledgeDocumentFile, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const orgId = c.get('orgId');
    const row = await withKnowledge(s.db, orgId, (tx) => servedDocument(tx, id));
    const key = uploadFinalKey(orgId, row.upload_id);
    for (const { adapter } of storesThatMayHold(s.adapters)) {
      if ((await adapter.head(key)) !== null) {
        const expiresAt = signedUrlExpiry(s.now(), UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
        return answerSignedUrl(c, await adapter.signGet(key, UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS), expiresAt);
      }
    }
    s.logger.warn('a knowledge document names a file that is in no store', { document: row.id });
    throw new DomainError('not_found', "This document's file is not available.");
  });

  routes.openapi(files.reprocessKnowledgeDocument, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const orgId = c.get('orgId');
    const row = await withKnowledge(s.db, orgId, async (tx) => {
      const current = await requireDocument(tx, id, true);
      const error = errorOf(current);
      if (current.status !== 'failed' || error === null || !error.retryable) {
        throw new DomainError(
          'conflict',
          current.status === 'failed'
            ? 'This document failed in a way another try will not fix. Upload a corrected file instead.'
            : 'Only a document that failed with a retryable error can be processed again.',
        );
      }
      const queued = await updateDocument(tx, id, { status: 'queued', stage: null, progress: null, error: null });
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.updated', queued);
      await s.jobs.send(processDocumentJob, { orgId, documentId: id }, { tx, singletonKey: id });
      return queued;
    });
    return c.json(documentJson(row), 202);
  });

  // The agent's search, as an admin tries it on the knowledge screen: the same index, fallback and
  // embedding, answered as chunks with their pages and scores (QUESTIONS.md Q23).
  routes.openapi(files.searchKnowledge, async (c) => {
    const body = c.req.valid('json');
    const s = services(c);
    const search = new KnowledgeSearch({ now: s.now, logger: s.logger, adapters: s.adapters, domains: s.domains });
    const results = await withKnowledge(s.db, c.get('orgId'), (tx) =>
      search.documentChunks(tx, body.query, body.limit ?? KNOWLEDGE_SEARCH.TOP_K),
    );
    return c.json({ results }, 200);
  });
}
