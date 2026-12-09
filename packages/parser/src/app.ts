// The parser role's app (7.7 "Parser service"; W1-PARSE brief, "What you export"): private endpoints,
// one file per request, served only in the `parser` role over the private network. They never join
// the edge's /v1/openapi.json, since the edge never routes them (10.8; briefs QUESTIONS.md Q16), so
// this file is not `routes.ts`, which the edge would discover.
//
//   GET  /check     200 while the parser takes files; 503 once it is draining
//   POST /extract   the file as the body; PARSE_REQUEST_HEADER: ExtractRequest. 200: an Extraction
//   POST /ocr       the file as the body; PARSE_REQUEST_HEADER: OcrRequest. 200: an Extraction
//
// A request whose parameters fail their schema is answered 400 before the file is read (contracts
// Q16, Q96), and so is an OCR page past the document's end, once the child has read it (Q97). One
// or two files are parsed at a time (PARSER_LIMITS.FILES_AT_ONCE_MAX); up to QUEUE_MAX more wait,
// and past that the parser answers 429. `drain()`, on SIGTERM, refuses new files with 503 and
// resolves once the files in hand are answered (7.7 "A deploying parser finishes the file in hand").

import {
  DocErrorCodeSchema,
  type Extraction,
  isRetryableDocError,
  PARSER_LIMITS,
  UPLOAD_LIMITS,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { type ChildEnd, type ChildLimits, type ChildOverride, memoryCap, runChild } from './children.ts';
import { OUTPUT_OVERHEAD_BYTES, QUEUE_MAX } from './limits.ts';
import {
  ChildAnswerSchema,
  type ChildJob,
  ExtractRequestSchema,
  frame,
  OcrRequestSchema,
  PARSE_REQUEST_HEADER,
} from './protocol.ts';

export interface ParserAppOptions {
  logger?: Logger;
  /** Files parsed at a time: PARSER_LIMITS.FILES_AT_ONCE_MIN to FILES_AT_ONCE_MAX. Default the most. */
  filesAtOnce?: number;
  /**
   * Tests only: changes the next child's entry or limits, so a test can make the parser's own timer
   * and watchdog kill a real child (README, "Tests"). Called once per file.
   */
  childOverride?: () => ChildOverride | undefined;
}

export interface ParserApp {
  app: OpenAPIHono;
  /** Takes no new file, and resolves once every file in hand is answered. */
  drain(): Promise<void>;
  /** Files being parsed, and waiting. */
  load(): { running: number; waiting: number };
}

const ProblemSchema = z.object({ error: z.string() }).openapi('ParserProblem');
const ParseHeadersSchema = z.object({
  [PARSE_REQUEST_HEADER]: z.string().openapi({ description: 'The request, as JSON (src/protocol.ts)' }),
});
const FileBodySchema = z.string().openapi({ format: 'binary' });
const ExtractionAnswerSchema = z.record(z.string(), z.unknown()).openapi('Extraction', {
  description: "The contracts' ExtractionSchema, camelCase (contracts Q16)",
});

const fileRoute = (path: '/extract' | '/ocr', summary: string) =>
  createRoute({
    method: 'post',
    path,
    summary,
    request: {
      headers: ParseHeadersSchema,
      body: { content: { 'application/octet-stream': { schema: FileBodySchema } }, required: true },
    },
    responses: {
      200: { description: 'The outcome', content: { 'application/json': { schema: ExtractionAnswerSchema } } },
      400: { description: 'Parameters the schemas refuse', content: { 'application/json': { schema: ProblemSchema } } },
      429: { description: 'Too many files waiting', content: { 'application/json': { schema: ProblemSchema } } },
      503: { description: 'Draining', content: { 'application/json': { schema: ProblemSchema } } },
    },
  });

const checkRoute = createRoute({
  method: 'get',
  path: '/check',
  summary: 'Whether the parser takes files (13.4)',
  responses: {
    200: {
      description: 'Taking files',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    503: { description: 'Draining', content: { 'application/json': { schema: ProblemSchema } } },
  },
});

export function createParserApp(options: ParserAppOptions = {}): ParserApp {
  const slots = Math.min(
    PARSER_LIMITS.FILES_AT_ONCE_MAX,
    Math.max(PARSER_LIMITS.FILES_AT_ONCE_MIN, options.filesAtOnce ?? PARSER_LIMITS.FILES_AT_ONCE_MAX),
  );
  let running = 0;
  const waiting: Array<() => void> = [];
  let draining = false;
  let drained: (() => void) | null = null;
  const settleDrain = (): void => {
    if (draining && running === 0 && waiting.length === 0) drained?.();
  };
  const acquire = async (): Promise<void> => {
    if (running < slots) {
      running += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
    settleDrain();
  };

  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: 'invalid request' }, 400);
      return undefined;
    },
  });

  app.openapi(checkRoute, (c) => (draining ? c.json({ error: 'draining' }, 503) : c.json({ ok: true as const }, 200)));

  const handle = async (c: Context, kind: ChildJob['kind']): Promise<Response> => {
    if (draining) return c.json({ error: 'draining' }, 503);
    let job: ChildJob;
    try {
      const raw: unknown = JSON.parse(c.req.header(PARSE_REQUEST_HEADER) ?? '');
      const parsed = (kind === 'extract' ? ExtractRequestSchema : OcrRequestSchema).safeParse(raw);
      if (!parsed.success) return c.json({ error: 'invalid request' }, 400);
      job = { kind, ...parsed.data } as ChildJob;
    } catch {
      return c.json({ error: 'invalid request' }, 400);
    }
    if (waiting.length >= QUEUE_MAX) return c.json({ error: 'busy' }, 429);
    const file = await readBody(c.req.raw, UPLOAD_LIMITS.KNOWLEDGE_DOCUMENT_MAX_BYTES);
    if (file === null) return c.json(failure('file_too_large', false), 200);

    await acquire();
    try {
      const limits: ChildLimits = {
        timeoutMs: job.limits.timeoutMs,
        memoryBytes: memoryCap(job.limits.memoryMb),
        outputBytes: job.limits.maxChars * 6 + OUTPUT_OVERHEAD_BYTES,
      };
      const end = await runChild(frame(job, file), limits, options.childOverride?.());
      const answer = toExtraction(end);
      if (answer === 'bad_request') return c.json({ error: 'a page is past the end of the document' }, 400);
      if (!answer.ok && answer.killed) {
        options.logger?.warn('parser child killed', { kind, end: end.end, code: answer.code });
      }
      return c.json(answer, 200);
    } finally {
      release();
    }
  };

  app.openapi(fileRoute('/extract', 'Extracts the text of one file (7.7)'), (c) => handle(c, 'extract') as never);
  app.openapi(fileRoute('/ocr', 'Reads the pages extract flagged (7.7)'), (c) => handle(c, 'ocr') as never);

  return {
    app,
    drain() {
      draining = true;
      return new Promise<void>((resolve) => {
        drained = resolve;
        settleDrain();
      });
    },
    load: () => ({ running, waiting: waiting.length }),
  };
}

function failure(code: z.infer<typeof DocErrorCodeSchema>, killed: boolean): Extraction {
  return { ok: false, code, retryable: isRetryableDocError(code), killed };
}

/** A child's end as an Extraction (contracts Q16), or a request to refuse with 400. */
function toExtraction(end: ChildEnd): Extraction | 'bad_request' {
  switch (end.end) {
    case 'timer':
      return failure('processing_timeout', true);
    case 'watchdog':
      return failure('internal_error', true);
    case 'output':
      return failure('content_too_large', false);
    case 'crashed':
      return failure('internal_error', true);
    case 'answered': {
      let parsed: ReturnType<typeof ChildAnswerSchema.safeParse>;
      try {
        parsed = ChildAnswerSchema.safeParse(JSON.parse(end.stdout));
      } catch {
        return failure('internal_error', true);
      }
      if (!parsed.success) return failure('internal_error', true);
      const answer = parsed.data;
      if (answer.ok) return { ok: true, pages: answer.pages, warnings: answer.warnings };
      if ('badRequest' in answer) return 'bad_request';
      const code = DocErrorCodeSchema.safeParse(answer.code);
      return code.success ? failure(code.data, false) : failure('internal_error', true);
    }
  }
}

/** The request body, or null past `max` bytes: the parser never holds more than one upload's cap. */
async function readBody(request: Request, max: number): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
