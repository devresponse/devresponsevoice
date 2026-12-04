// Greeting audio conversion (7.7 "Greetings"; 10.9 step 5): the parser service (W1-PARSE) converts an
// uploaded WAV or MP3 greeting into the clip format of the agent's engine
// (`EngineCapabilities.fixtureFormat`). A greeting is the other untrusted upload, so only the parser
// opens it, in a child process with time and memory limits, and what the parser returns crosses a
// process boundary from the hostile-file container (7.7 "Accepted risk"): the caller validates it with
// GreetingConversionSchema. CamelCase, like the extraction schemas, because the parser's endpoint is
// private to W1-PARSE (QUESTIONS.md Q16).
//
// Not a dependency in DEPENDENCIES: conversion runs on our own parser, with no vendor behind it to fail
// over to. The caller reaches it through this interface (AGENTS.md rule 3), never through W1-PARSE's
// package.

import { z } from 'zod';
import { DocErrorCodeSchema, isRetryableDocError } from '../documents.ts';
import { type FixtureFormat, FixtureFormatSchema } from './voice-engine.ts';

/** The types a greeting upload may have (10.9 step 2: "greetings: WAV or MP3 up to 5 MB"). */
export const GreetingTypeSchema = z.enum(['wav', 'mp3']);
export type GreetingType = z.infer<typeof GreetingTypeSchema>;

/**
 * The limits one conversion runs under. The design gives no numbers for audio beyond the 5 MB upload
 * cap (UPLOAD_LIMITS.GREETING_MAX_BYTES), so the caller passes them; QUESTIONS.md Q16 has the reading.
 */
export const GreetingLimitsSchema = z.strictObject({
  /** For the conversion as a whole; the parser kills the child after it. */
  timeoutMs: z.number().int().positive(),
  /** Per child process (7.7: "512 MB–1 GB per child"). */
  memoryMb: z.number().int().positive(),
  /**
   * The longest greeting kept. A longer one fails: `parse_limit_exceeded` when its header already
   * states more, before decoding; `content_too_large` when decoding finds it (GreetingErrorCodeSchema).
   */
  maxDurationMs: z.number().int().positive(),
});
export type GreetingLimits = z.infer<typeof GreetingLimitsSchema>;

/**
 * The codes a conversion fails with: the document codes that apply to audio (7.7 "Errors").
 * - `unsupported_file_type`: the bytes aren't of the type given: neither WAV nor MP3, or the other of
 *   the two (7.7 "File checks": the declared type only has to agree).
 * - `empty_file`: no audio in it.
 * - `corrupt_file`: the decoder can't read it.
 * - `parse_limit_exceeded`: a limit checked before decoding, such as a header claiming more than
 *   `maxDurationMs`, final at once.
 * - `content_too_large`: the decoded audio runs past `maxDurationMs`, final at once.
 * - `processing_timeout` and `internal_error`: as for documents, retryable.
 */
export const GreetingErrorCodeSchema = DocErrorCodeSchema.extract([
  'unsupported_file_type',
  'empty_file',
  'corrupt_file',
  'parse_limit_exceeded',
  'content_too_large',
  'processing_timeout',
  'internal_error',
]);
export type GreetingErrorCode = z.infer<typeof GreetingErrorCodeSchema>;

/**
 * What `convert` answers.
 * - Success: the clip, its format, which is exactly the target asked for (the caller refuses anything
 *   else), and its length. The caller also checks the first bytes against `format.contentType` before
 *   storing it, as uploads are checked (10.9).
 * - Failure: as ExtractionSchema's. `retryable` is always `isRetryableDocError(code)`, and `killed`
 *   marks a child the parser's timer killed (`processing_timeout`) or its memory watchdog killed
 *   (`internal_error`), and a greeting the parser took and then lost when its container died at its
 *   memory limit (`internal_error`; Q16). The caller counts kills per greeting and, at
 *   PARSER_LIMITS.KILLS_BEFORE_FAILURE, rejects it as `parse_limit_exceeded` without another try, so a
 *   bomb can't crash-loop the parser (7.7 "Limits").
 */
export const GreetingConversionSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    audio: z.instanceof(Uint8Array).refine((audio) => audio.byteLength > 0, 'a converted clip has audio'),
    format: FixtureFormatSchema,
    durationMs: z.number().int().positive(),
  }),
  z
    .strictObject({
      ok: z.literal(false),
      code: GreetingErrorCodeSchema,
      /** Always `isRetryableDocError(code)` (7.7 "Errors"). */
      retryable: z.boolean(),
      /** The child was killed, or the greeting lost with the parser: `processing_timeout` or `internal_error`. */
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
          message: 'a kill is reported as processing_timeout or internal_error, and the caller counts it',
        });
      }
    }),
]);
export type GreetingConversion = z.infer<typeof GreetingConversionSchema>;

/** Whether a successful conversion is in exactly the format asked for. */
export function isTargetFormat(format: FixtureFormat, target: FixtureFormat): boolean {
  return (
    format.contentType === target.contentType &&
    format.sampleRateHz === target.sampleRateHz &&
    format.channels === target.channels
  );
}

export interface GreetingConverter {
  readonly id: 'local';
  /**
   * Converts one greeting to `target`: the `fixtureFormat` of an engine with `can.fixtures`. The job
   * that POST /v1/agents or PATCH /v1/agents/{id} queues (10.4 "Agents"; 10.9 step 5) converts once
   * for each format among the agent's engines that play clips; the others speak the greeting's text
   * (SessionPlan.greeting). `file.type` is the upload's checked type (UploadRecord.checkedType), and
   * the bytes must agree with it (7.7 "File checks"): bytes of the other type, or of neither, fail as
   * `unsupported_file_type` and are never converted as the type they turn out to be. Outcomes are
   * values. A VendorError only when the parser can't be reached before it took the file
   * (`unavailable`), or for a request the schemas refuse: `limits` GreetingLimitsSchema refuses or a
   * `target` FixtureFormatSchema refuses is `invalid_request`, thrown before the file is read, as the
   * parser's endpoint answers 400. A file it took and then lost with its container is a `killed`
   * `internal_error`, as for documents, never a VendorError, though the connection it sent the file on
   * drops: the job counts it as a kill (Q16).
   */
  convert(
    file: { bytes: Uint8Array; type: GreetingType },
    target: FixtureFormat,
    limits: GreetingLimits,
  ): Promise<GreetingConversion>;
  /** A read-only health check of the parser (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
