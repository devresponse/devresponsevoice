// Text extraction from uploaded documents (7.7): `local` runs in the parser service (W1-PARSE);
// `azure_di` is coded only if the labelled questions show losses on real files.
//
// What the parser returns crosses a process boundary from a service that opens hostile files (7.7,
// "Accepted risk"), so the runner validates it with these schemas. They are camelCase: the parser's
// endpoint is private to W1-PARSE, not part of the public API.

import { z } from 'zod';
import type { DocumentLang } from '../common.ts';
import { DocErrorCodeSchema, isRetryableDocError } from '../documents.ts';

/** 7.7 "Limits, to tune on real files". */
export const ParseLimitsSchema = z.strictObject({
  /** For one `extract` or `ocr` call as a whole (7.7: "60 s per document for text"). */
  timeoutMs: z.number().int().positive(),
  /** For each page `ocr` reads (7.7: "a per-page timeout for OCR"). */
  ocrPageTimeoutMs: z.number().int().positive(),
  /** Per child process (7.7: "512 MB–1 GB per child"). */
  memoryMb: z.number().int().positive(),
  /** Checked before extraction (7.7). */
  maxPages: z.number().int().positive(),
  /** Characters of normalized text per document (7.7). */
  maxChars: z.number().int().positive(),
  /** Images up to about 16 megapixels (7.7). */
  maxImagePixels: z.number().int().positive(),
});
export type ParseLimits = z.infer<typeof ParseLimitsSchema>;

export const ExtractedPageSchema = z.strictObject({
  /** 1-based page number. */
  n: z.number().int().positive(),
  /** Normalized (7.7 "Every file"): NFKC, no zero-width or bidirectional controls, no hidden Word text. */
  text: z.string(),
  source: z.enum(['text', 'ocr']),
  /** OCR confidence from 0 to 100; low values add a warning (7.7). */
  confidence: z.number().min(0).max(100).optional(),
  /** No usable text layer: send this page to `ocr` (7.7, "Scanned PDF pages"). */
  needsOcr: z.boolean().optional(),
});
export type ExtractedPage = z.infer<typeof ExtractedPageSchema>;

/**
 * What `extract` and `ocr` answer. A failure's codes (7.7 "Errors"; QUESTIONS.md Q16):
 * - `parse_limit_exceeded` from the parser itself means a limit checked before parsing (the page
 *   count, an image's pixels, the DOCX preflight), final at once. Overrunning the output cap
 *   (`maxChars`) is `content_too_large`, final at once.
 * - A child the parser's timer or memory watchdog killed is `killed`, with a retryable code:
 *   `processing_timeout` for the timer, `internal_error` for the watchdog. So is a file the parser
 *   accepted and then lost, when its container died at its memory limit: the `local` adapter reports
 *   it this way rather than throwing a VendorError that would feed the breaker. A connection refused
 *   before the parser took the file stays a VendorError.
 * - W1-KNOW counts kills per document, and at PARSER_LIMITS.KILLS_BEFORE_FAILURE records
 *   `parse_limit_exceeded` (final) without another try, so a bomb can't crash-loop the service
 *   (7.7 "Limits").
 */
export const ExtractionSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    pages: z.array(ExtractedPageSchema),
    /** Partial success, such as unreadable or low-confidence pages: the document still becomes ready (7.7). */
    warnings: z.array(z.string().max(500)).max(1000),
  }),
  z
    .strictObject({
      ok: z.literal(false),
      code: DocErrorCodeSchema,
      /** Always `isRetryableDocError(code)`, as in DocErrorSchema (7.7 "Errors"). */
      retryable: z.boolean(),
      /** The child was killed, or the file lost with the parser: `processing_timeout` or `internal_error`. */
      killed: z.boolean(),
    })
    .superRefine((failure, ctx) => {
      if (failure.retryable !== isRetryableDocError(failure.code)) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryable'],
          message: `${failure.code} is ${isRetryableDocError(failure.code) ? 'retryable' : 'final'} (7.7 "Errors")`,
        });
      }
      if (failure.killed && failure.code !== 'processing_timeout' && failure.code !== 'internal_error') {
        ctx.addIssue({
          code: 'custom',
          path: ['code'],
          message: 'a kill is reported as processing_timeout or internal_error, and W1-KNOW counts it',
        });
      }
    }),
]);
export type Extraction = z.infer<typeof ExtractionSchema>;

export const ExtractableTypeSchema = z.enum(['pdf', 'docx', 'txt', 'md']);
export type ExtractableType = z.infer<typeof ExtractableTypeSchema>;

/**
 * Outcomes are values (Extraction). Throws a VendorError only when the extractor can't be reached
 * before it took the file, or for `limits` ParseLimitsSchema refuses (`invalid_request`, before the
 * file is read, as the parser's endpoint answers 400; Q16).
 */
export interface DocumentExtractor {
  readonly id: 'local' | 'azure_di';
  extract(
    file: { bytes: Uint8Array; type: ExtractableType; langs: DocumentLang[] },
    limits: ParseLimits,
  ): Promise<Extraction>;
  /** OCR of the pages `extract` flagged. */
  ocr(file: { bytes: Uint8Array; pages: number[]; langs: DocumentLang[] }, limits: ParseLimits): Promise<Extraction>;
  /** A read-only health check of the extractor (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
