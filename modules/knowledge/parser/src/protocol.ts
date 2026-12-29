// What crosses the parser's two boundaries, both owned by this package (W1-PARSE brief, "What you
// export"): the private HTTP endpoints between the `local` clients and the parser role, and the pipes
// between the parser role and each child. JSON in camelCase (contracts README rule 3; Q16).
//
// HTTP: the file is the request body, as application/octet-stream; what to do with it is one JSON
// header, PARSE_REQUEST_HEADER, checked with the schemas below. The answer is the contracts'
// ExtractionSchema, which the client checks again, because it comes from the container that opens
// hostile files (7.7 "Accepted risk").
//
// Pipes: the child reads a frame on stdin (a 4-byte big-endian length, that many bytes of JSON
// naming the job, then the file) and writes one JSON answer on stdout, ChildAnswer.

import {
  DocumentLangSchema,
  ExtractableTypeSchema,
  ExtractedPageSchema,
  FixtureFormatSchema,
  GreetingLimitsSchema,
  GreetingTypeSchema,
  ParseLimitsSchema,
} from '@devresponse/voice-contracts';
import { z } from 'zod';

/** The header that carries an extract or OCR request's parameters, as JSON. */
export const PARSE_REQUEST_HEADER = 'x-voice-parse';

export const ExtractRequestSchema = z.strictObject({
  type: ExtractableTypeSchema,
  langs: z.array(DocumentLangSchema).max(2),
  limits: ParseLimitsSchema,
});
export type ExtractRequest = z.infer<typeof ExtractRequestSchema>;

export const OcrRequestSchema = z.strictObject({
  /** 1-based page numbers, each once. */
  pages: z
    .array(z.number().int().positive())
    .min(1)
    .refine((pages) => new Set(pages).size === pages.length, 'each page once'),
  langs: z.array(DocumentLangSchema).max(2),
  limits: ParseLimitsSchema,
});
export type OcrRequest = z.infer<typeof OcrRequestSchema>;

export const GreetingRequestSchema = z.strictObject({
  /** The upload's checked type; the bytes must agree (GreetingConverter.convert). */
  type: GreetingTypeSchema,
  target: FixtureFormatSchema,
  limits: GreetingLimitsSchema,
});
export type GreetingRequest = z.infer<typeof GreetingRequestSchema>;

/** A job as the child reads it. */
export const ChildJobSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('extract'), ...ExtractRequestSchema.shape }),
  z.strictObject({ kind: z.literal('ocr'), ...OcrRequestSchema.shape }),
  z.strictObject({ kind: z.literal('greeting'), ...GreetingRequestSchema.shape }),
]);
export type ChildJob = z.infer<typeof ChildJobSchema>;

/**
 * What a child answers. `pages` and `failed` become an Extraction; `badRequest` is a request the
 * parser can only refuse once it has read the file, such as an OCR page past the document's end,
 * which the endpoint answers with 400 (contracts Q97).
 */
export const ChildAnswerSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    pages: z.array(ExtractedPageSchema),
    warnings: z.array(z.string()),
  }),
  z.strictObject({ ok: z.literal(false), code: z.string() }),
  z.strictObject({ ok: z.literal(false), badRequest: z.string() }),
]);
export type ChildAnswer = z.infer<typeof ChildAnswerSchema>;

/**
 * A converted greeting, on the wire from the child to the parent and from the parser to the client:
 * the clip in base64, since JSON has no bytes. The client turns it back into GreetingConversionSchema.
 */
export const WireGreetingSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    audio: z.base64(),
    format: FixtureFormatSchema,
    durationMs: z.number().int().positive(),
  }),
  z.strictObject({ ok: z.literal(false), code: z.string() }),
]);
export type WireGreeting = z.infer<typeof WireGreetingSchema>;

/** Writes the frame a child reads on stdin. */
export function frame(job: ChildJob, file: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(job));
  const out = new Uint8Array(4 + head.length + file.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(file, 4 + head.length);
  return out;
}

/** Reads the frame back, in the child. */
export function unframe(bytes: Uint8Array): { job: unknown; file: Uint8Array } {
  if (bytes.length < 4) throw new Error('frame too short');
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (4 + length > bytes.length) throw new Error('frame header past the end');
  const job: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  return { job, file: bytes.subarray(4 + length) };
}
