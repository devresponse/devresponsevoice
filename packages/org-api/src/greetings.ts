// Greeting conversion (design 10.9 step 5; 10.4 "Agents"): the job that `POST /v1/agents` and
// `PATCH /v1/agents/{id}` queue when they attach a recorded greeting. It converts the recording once
// for each clip format among the coded `voice.inbound` engines that play clips (`can.fixtures`), through
// the parser's GreetingConverter (`domain(services, 'greetings')`), and stores each clip in the upload's
// own folder, where the drift job leaves it while the upload is live (contracts Q182). An engine that
// plays no clips, and any engine while its clip is missing, speaks the greeting's text (Q201).
//
// Kills (7.7 "Limits"): a conversion the parser lost with its child or container is tried again in the
// same run, and after PARSER_LIMITS.KILLS_BEFORE_FAILURE kills the greeting is given up for that
// format, never retried, so a bomb can't crash-loop the parser (QUESTIONS.md Q15).

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  type FixtureFormat,
  GreetingConversionSchema,
  type GreetingLimits,
  type GreetingType,
  isTargetFormat,
  PARSER_LIMITS,
  UPLOAD_LIMITS,
  uploadFolder,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { orgDb, withOrg } from '@devresponse/voice-db';

/**
 * The limits each conversion runs under (contracts Q16): 7.7's 60 s per document and 512 MB per child,
 * and greetings of up to 60 s (QUESTIONS.md Q16).
 */
export const GREETING_LIMITS: GreetingLimits = {
  timeoutMs: PARSER_LIMITS.DOCUMENT_TIMEOUT_MS,
  memoryMb: PARSER_LIMITS.CHILD_MEMORY_MIN_BYTES / 1_000_000,
  maxDurationMs: 60_000,
};

const EXTENSION: Readonly<Record<FixtureFormat['contentType'], string>> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
};

/**
 * Where a greeting's clip in `format` is stored: `orgs/{org}/files/{upload}/clip-{rate}-{channels}.{ext}`,
 * in the upload's folder (QUESTIONS.md Q14). Call setup reads it from there to sign the plan's
 * `fixtureUrl`.
 */
export function greetingClipKey(orgId: string, uploadId: string, format: FixtureFormat): string {
  return `${uploadFolder(orgId, uploadId)}clip-${format.sampleRateHz}-${format.channels}.${EXTENSION[format.contentType]}`;
}

/** The distinct clip formats of the coded inbound engines that play clips, in the binding's order. */
export function clipFormats(s: Services): FixtureFormat[] {
  const formats: FixtureFormat[] = [];
  for (const { adapter } of s.adapters.adapters('voice.inbound')) {
    const format = adapter.can.fixtures ? adapter.can.fixtureFormat : null;
    if (format !== null && !formats.some((known) => isTargetFormat(known, format))) formats.push({ ...format });
  }
  return formats;
}

/** Whether the first bytes are of the content type (10.9: "checks the first bytes"). */
export function startsAs(bytes: Uint8Array, contentType: FixtureFormat['contentType']): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (contentType === 'audio/wav') return bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE';
  if (bytes.length >= 3 && ascii(0, 3) === 'ID3') return true;
  return bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Reads the original from the first store that has it (7.1 "reads try both"), or null. */
async function readOriginal(s: Services, key: string): Promise<Uint8Array | null> {
  for (const { adapter } of s.adapters.adapters('storage')) {
    const stream = await adapter.get(key, UPLOAD_LIMITS.GREETING_MAX_BYTES);
    if (stream !== null) return readAll(stream);
  }
  return null;
}

/** A conversion failed in a way the job retries: the parser couldn't be reached, or a retryable code. */
export class GreetingRetryError extends Error {
  override readonly name = 'GreetingRetryError';
}

export type GreetingOutcome =
  | { outcome: 'stale' }
  | { outcome: 'no_formats' }
  | { outcome: 'converted'; stored: string[]; failed: string[] };

/**
 * Converts the agent's greeting upload to every clip format and stores the clips. Answers `stale` when
 * the agent no longer holds that upload (replaced, removed or deleted since), which is not an error.
 * Throws GreetingRetryError, or the converter's VendorError, for a failure worth another attempt.
 */
export async function convertGreeting(
  s: Services,
  input: { orgId: string; agentId: string; uploadId: string },
  logger: Logger,
): Promise<GreetingOutcome> {
  const upload = await withOrg(s.db, input.orgId, async (tx) => {
    const agent = await orgDb(tx)
      .selectFrom('agents')
      .select('greeting_upload_id')
      .where('id', '=', input.agentId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (agent?.greeting_upload_id !== input.uploadId) return null;
    return domain(s, 'uploads').get(tx, input.uploadId);
  });
  if (upload === null || upload.status !== 'attached' || upload.finalKey === null || upload.checkedType === null) {
    return { outcome: 'stale' };
  }
  const formats = clipFormats(s);
  if (formats.length === 0) return { outcome: 'no_formats' };
  const bytes = await readOriginal(s, upload.finalKey);
  if (bytes === null) throw new GreetingRetryError('the greeting is in no store yet');
  const converter = domain(s, 'greetings');
  const store = s.adapters.adapterFor('storage');
  const stored: string[] = [];
  const failed: string[] = [];
  let retry = false;
  for (const format of formats) {
    const key = greetingClipKey(input.orgId, input.uploadId, format);
    let kills = 0;
    for (;;) {
      const result = GreetingConversionSchema.parse(
        await converter.convert({ bytes, type: upload.checkedType as GreetingType }, format, GREETING_LIMITS),
      );
      if (result.ok) {
        if (!isTargetFormat(result.format, format) || !startsAs(result.audio, format.contentType)) {
          logger.error('greeting conversion answered another format than asked', { upload: input.uploadId });
          failed.push(key);
          break;
        }
        await store.put(key, new Blob([result.audio]).stream(), { contentType: format.contentType });
        stored.push(key);
        break;
      }
      if (result.killed) {
        kills += 1;
        if (kills < PARSER_LIMITS.KILLS_BEFORE_FAILURE) continue;
        logger.warn('greeting given up after the parser was killed on it', { upload: input.uploadId, kills });
        failed.push(key);
        break;
      }
      if (result.retryable) retry = true;
      else logger.warn('greeting could not be converted', { upload: input.uploadId, code: result.code });
      failed.push(key);
      break;
    }
  }
  if (retry) throw new GreetingRetryError('a greeting conversion failed in a way worth another attempt');
  return { outcome: 'converted', stored, failed };
}
