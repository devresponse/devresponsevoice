// 10.4 "Uploads", "Knowledge", "Deletions" and "Live events", with 10.9 "Signed uploads" and
// "Live events stream" and 7.7. Statuses, stages, error codes, counts and the deletion record are
// the contracts' (`src/documents.ts`).

import {
  DeletionRecordSchema,
  DOC_STATUSES,
  DocCountsSchema,
  DocErrorSchema,
  DocProgressSchema,
  DocStageSchema,
  DocStatusSchema,
  ExtractableTypeSchema,
  UPLOAD_LIMITS,
  UploadKindSchema,
  UploadStatusSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema } from '../../paging.ts';
import { defineRoute, jsonResponse, redirectResponse } from '../../route.ts';
import { Id, IdParams, SIGNED_URL_DESCRIPTION, SignedUrlSchema, Stamps, Timestamp, text } from '../shared.ts';

// Uploads (10.9 "Signed uploads") -------------------------------------------------------------------

export const UploadCreateSchema = z
  .object({
    kind: UploadKindSchema,
    file_name: text(255),
    content_type: text(255).meta({ example: 'application/pdf' }),
    size_bytes: z
      .number()
      .int()
      .positive()
      .max(UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES)
      .meta({ description: "The file's size. Documents up to 25 MB, greetings up to 5 MB." }),
  })
  .meta({ id: 'UploadCreate' });

export const UploadSchema = z
  .object({
    id: Id.meta({ description: 'The `upload_id` a document or an agent attaches.' }),
    kind: UploadKindSchema,
    status: UploadStatusSchema,
    file_name: z.string(),
    content_type: z.string().meta({ description: 'Declared at creation; the checked type once ready.' }),
    size_bytes: z.number().int().nonnegative(),
    expires_at: Timestamp.nullable().meta({ description: 'When an upload not yet attached is deleted.' }),
    ...Stamps,
  })
  .meta({ id: 'Upload' });

export const UploadTargetSchema = z
  .object({
    upload: UploadSchema,
    put_url: z.string().meta({ description: 'Send the file here with PUT, straight to storage, within 10 minutes.' }),
    put_headers: z
      .record(z.string(), z.string())
      .meta({ description: 'Headers the PUT must carry, such as Content-Type, which the signature fixes.' }),
    put_expires_at: Timestamp,
  })
  .meta({ id: 'UploadTarget' });

const uploadKindPermissions = [
  {
    table: 'UPLOAD_KIND_PERMISSIONS',
    when: '`kind` is `knowledge_document`',
    permission: 'voice.knowledge.manage',
  },
  { table: 'UPLOAD_KIND_PERMISSIONS', when: '`kind` is `greeting`', permission: 'voice.agents.manage' },
] as const;

export const createUpload = defineRoute(
  { group: 'uploads', extraPermissions: uploadKindPermissions },
  {
    method: 'post',
    path: '/v1/uploads',
    operationId: 'createUpload',
    tags: ['Uploads'],
    summary: 'Start an upload: a signed PUT URL for one file',
    request: { body: { content: { 'application/json': { schema: UploadCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(UploadTargetSchema, 'Where to send the file.') },
  },
);

export const completeUpload = defineRoute(
  { group: 'uploads', extraPermissions: uploadKindPermissions },
  {
    method: 'post',
    path: '/v1/uploads/{id}/complete',
    operationId: 'completeUpload',
    tags: ['Uploads'],
    summary: 'Check the uploaded file and mark it ready',
    description:
      "Reads the real size and first bytes, refuses an empty or oversized file or one whose bytes don't match its type, and moves it to a key no signed URL can write. A refused file is marked rejected and answered 422 with the reason; start a new upload for it. Completing a ready upload again answers it unchanged (modules/core/uploads QUESTIONS.md Q8).",
    request: { params: IdParams },
    responses: { 200: jsonResponse(UploadSchema, 'The upload, ready.') },
  },
);

// Knowledge (7.7) --------------------------------------------------------------------------------

export const KnowledgeDocumentSchema = z
  .object({
    id: Id,
    upload_id: Id,
    title: z.string(),
    type: ExtractableTypeSchema,
    status: DocStatusSchema,
    stage: DocStageSchema.nullable(),
    progress: DocProgressSchema,
    error: DocErrorSchema.nullable(),
    warnings: z.array(z.string()),
    counts: DocCountsSchema,
    ...Stamps,
  })
  .meta({ id: 'KnowledgeDocument' });

export const KnowledgeDocumentCreateSchema = z
  .object({
    upload_id: Id.meta({ description: 'A ready `knowledge_document` upload.' }),
    title: text(200).optional().meta({ description: 'Defaults to the file name.' }),
  })
  .meta({ id: 'KnowledgeDocumentCreate' });

const statusCounts = Object.fromEntries(DOC_STATUSES.map((status) => [status, z.number().int().nonnegative()])) as {
  [K in (typeof DOC_STATUSES)[number]]: z.ZodNumber;
};

export const KnowledgeDocumentPageSchema = z
  .object({
    items: z.array(KnowledgeDocumentSchema),
    next_cursor: z.string().nullable(),
    counts: z.object(statusCounts).meta({ description: 'How many documents are in each status, whatever the filter.' }),
  })
  .meta({ id: 'KnowledgeDocumentPage' });

export const DeletionStartedSchema = z
  .object({ deletion_id: Id.meta({ description: 'Follow it with GET /v1/deletions/{id}.' }) })
  .meta({ id: 'DeletionStarted' });

export const KnowledgeSearchSchema = z
  .object({ query: text(1000), limit: z.number().int().min(1).max(50).optional() })
  .meta({ id: 'KnowledgeSearch' });

export const KnowledgeSearchResultSchema = z
  .object({
    results: z.array(
      z.object({
        document_id: Id,
        chunk_id: Id,
        text: z.string(),
        page: z.number().int().positive().nullable(),
        score: z.number(),
      }),
    ),
  })
  .meta({ id: 'KnowledgeSearchResult' });

export const createKnowledgeDocument = defineRoute(
  { group: 'knowledge' },
  {
    method: 'post',
    path: '/v1/knowledge/documents',
    operationId: 'createKnowledgeDocument',
    tags: ['Knowledge'],
    summary: 'Add a document from an upload and queue its processing',
    request: { body: { content: { 'application/json': { schema: KnowledgeDocumentCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(KnowledgeDocumentSchema, 'The document, queued.') },
  },
);

export const listKnowledgeDocuments = defineRoute(
  { group: 'knowledge' },
  {
    method: 'get',
    path: '/v1/knowledge/documents',
    operationId: 'listKnowledgeDocuments',
    tags: ['Knowledge'],
    summary: 'List documents, with counts per status',
    request: { query: PageQuerySchema.extend({ status: DocStatusSchema.optional() }) },
    responses: { 200: jsonResponse(KnowledgeDocumentPageSchema, 'A page of documents.') },
  },
);

export const getKnowledgeDocument = defineRoute(
  { group: 'knowledge' },
  {
    method: 'get',
    path: '/v1/knowledge/documents/{id}',
    operationId: 'getKnowledgeDocument',
    tags: ['Knowledge'],
    summary: "A document's status, stage, progress, error, warnings and counts",
    request: { params: IdParams },
    responses: { 200: jsonResponse(KnowledgeDocumentSchema, 'The document.') },
  },
);

export const getKnowledgeDocumentText = defineRoute(
  { group: 'knowledge' },
  {
    method: 'get',
    path: '/v1/knowledge/documents/{id}/text',
    operationId: 'getKnowledgeDocumentText',
    tags: ['Knowledge'],
    summary: 'The extracted text the agent reads',
    request: { params: IdParams },
    responses: {
      200: { description: 'The text, as plain text.', content: { 'text/plain': { schema: z.string() } } },
    },
  },
);

export const getKnowledgeDocumentFile = defineRoute(
  { group: 'knowledge' },
  {
    method: 'get',
    path: '/v1/knowledge/documents/{id}/file',
    operationId: 'getKnowledgeDocumentFile',
    tags: ['Knowledge'],
    summary: 'The original file: a redirect to a signed URL valid 5 minutes, as an attachment',
    description: SIGNED_URL_DESCRIPTION,
    request: { params: IdParams },
    responses: {
      200: jsonResponse(SignedUrlSchema, 'The signed URL, when asked with `Accept: application/json`.'),
      302: redirectResponse('Redirect to the file.'),
    },
  },
);

export const reprocessKnowledgeDocument = defineRoute(
  { group: 'knowledge' },
  {
    method: 'post',
    path: '/v1/knowledge/documents/{id}/reprocess',
    operationId: 'reprocessKnowledgeDocument',
    tags: ['Knowledge'],
    summary: 'Process a document again after a retryable failure',
    request: { params: IdParams },
    responses: { 202: jsonResponse(KnowledgeDocumentSchema, 'The document, queued again.') },
  },
);

export const deleteKnowledgeDocument = defineRoute(
  { group: 'knowledge' },
  {
    method: 'delete',
    path: '/v1/knowledge/documents/{id}',
    operationId: 'deleteKnowledgeDocument',
    tags: ['Knowledge'],
    summary: 'Delete a document from every store, with evidence',
    request: { params: IdParams },
    responses: { 202: jsonResponse(DeletionStartedSchema, 'The deletion started.') },
  },
);

export const searchKnowledge = defineRoute(
  { group: 'knowledge' },
  {
    method: 'post',
    path: '/v1/knowledge/search',
    operationId: 'searchKnowledge',
    tags: ['Knowledge'],
    summary: "Search the organization's documents as the agent does",
    request: { body: { content: { 'application/json': { schema: KnowledgeSearchSchema } }, required: true } },
    responses: { 200: jsonResponse(KnowledgeSearchResultSchema, 'The best matching passages.') },
  },
);

export const getDeletion = defineRoute(
  { group: 'deletions' },
  {
    method: 'get',
    path: '/v1/deletions/{id}',
    operationId: 'getDeletion',
    tags: ['Knowledge'],
    summary: "A deletion's evidence: each store's counts and verification times",
    request: { params: IdParams },
    responses: { 200: jsonResponse(DeletionRecordSchema.meta({ id: 'Deletion' }), 'The deletion.') },
  },
);

// Live events (10.9) ------------------------------------------------------------------------------

/** The events stream's request and answer, shared by `/v1/events/stream` and `/v1/ops/events/stream`. */
export const EventStreamHeadersSchema = z.object({
  'last-event-id': z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .optional()
    .meta({
      description: 'The last event ID received; the stream resends what came after it, up to 24 hours back.',
    }),
});

export const eventStreamResponse = {
  description:
    "Server-sent events. Each event's `id` is the event ID, its `event` the event type, and its `data` one EventEnvelope as JSON (contracts `EventEnvelopeSchema`). A comment heartbeat every 15 s; the stream closes when the token expires.",
  content: { 'text/event-stream': { schema: z.string() } },
} as const;

export const streamEvents = defineRoute(
  { group: 'events' },
  {
    method: 'get',
    path: '/v1/events/stream',
    operationId: 'streamEvents',
    tags: ['Events'],
    summary: 'Live events for the organization',
    description: 'Each event is sent only when the token may read its object (contracts `streamEventRouteGroup`).',
    request: { headers: EventStreamHeadersSchema },
    responses: { 200: eventStreamResponse },
  },
);

export const FILE_ROUTES = [
  createUpload,
  completeUpload,
  createKnowledgeDocument,
  listKnowledgeDocuments,
  getKnowledgeDocument,
  getKnowledgeDocumentText,
  getKnowledgeDocumentFile,
  reprocessKnowledgeDocument,
  deleteKnowledgeDocument,
  searchKnowledge,
  getDeletion,
  streamEvents,
] as const;
