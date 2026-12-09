// The local clients read the parser's answers through a byte cap (7.7: the parser is the container
// we assume can be taken over), so an answer past it is a lost file, never read to the end.

import { type ParseLimits, VendorError } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  ERROR_ANSWER_MAX_BYTES,
  extractionAnswerBytes,
  type Fetch,
  greetingAnswerBytes,
  LocalDocumentExtractor,
  LocalGreetingConverter,
} from '../src/index.ts';

const LIMITS: ParseLimits = {
  timeoutMs: 5_000,
  ocrPageTimeoutMs: 5_000,
  memoryMb: 256,
  maxPages: 10,
  maxChars: 1_000,
  maxImagePixels: 1_000_000,
};
const LOST = { ok: false, code: 'internal_error', retryable: true, killed: true };
const FILE = { bytes: new TextEncoder().encode('hello'), type: 'txt' as const, langs: ['en' as const] };

/** A fetch answering `status` with a body of `size` bytes in 1 KB chunks, counting the chunks pulled. */
function streaming(status: number, size: number, prefix = '') {
  const state = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(1024).fill(0x20);
  const fetcher: Fetch = async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        state.pulled += 1;
        if (sent === 0 && prefix !== '') {
          const head = new TextEncoder().encode(prefix);
          sent += head.byteLength;
          controller.enqueue(head);
          return;
        }
        if (sent >= size) return controller.close();
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return new Response(body, { status });
  };
  return { fetcher, state };
}

describe('local client answer caps', () => {
  it('reads a 200 within the cap', async () => {
    const answer = { ok: true, pages: [{ n: 1, text: 'hello', source: 'text' }], warnings: [] };
    const extractor = new LocalDocumentExtractor({
      url: 'http://parser.test',
      fetch: async () => new Response(JSON.stringify(answer), { status: 200 }),
    });
    const result = await extractor.extract(FILE, LIMITS);
    expect(result.ok).toBe(true);
  });

  it('treats a 200 past the extraction cap as lost, and stops reading it', async () => {
    const cap = extractionAnswerBytes(LIMITS);
    const { fetcher, state } = streaming(200, cap * 4, '{"ok":true,"pages":[],"warnings":[],"x":"');
    const extractor = new LocalDocumentExtractor({ url: 'http://parser.test', fetch: fetcher });
    expect(await extractor.extract(FILE, LIMITS)).toEqual(LOST);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(Math.ceil(cap / 1024) + 4);
  });

  it('treats an error answer past 4 KB as lost, and a GET check past it as unavailable', async () => {
    const { fetcher, state } = streaming(503, ERROR_ANSWER_MAX_BYTES * 100);
    const extractor = new LocalDocumentExtractor({ url: 'http://parser.test', fetch: fetcher });
    expect(await extractor.extract(FILE, LIMITS)).toEqual(LOST);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(ERROR_ANSWER_MAX_BYTES / 1024 + 4);
    const checked = await extractor.check().then(
      () => null,
      (error: unknown) => error,
    );
    expect(checked).toBeInstanceOf(VendorError);
    expect((checked as VendorError).kind).toBe('unavailable');
  });

  it('still reads a short error answer for its kind', async () => {
    const extractor = new LocalDocumentExtractor({
      url: 'http://parser.test',
      fetch: async () => new Response('{"error":"busy"}', { status: 429 }),
    });
    const error = await extractor.extract(FILE, LIMITS).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((error as VendorError).kind).toBe('rate_limited');
  });

  it('treats a greeting answer past its cap as lost, and stops reading it', async () => {
    const target = { contentType: 'audio/wav', sampleRateHz: 8_000, channels: 1 } as const;
    const limits = { timeoutMs: 5_000, memoryMb: 256, maxDurationMs: 1_000 };
    const cap = greetingAnswerBytes(target, limits);
    const { fetcher, state } = streaming(200, cap * 4, '{"ok":true,"audio":"');
    const converter = new LocalGreetingConverter({ url: 'http://parser.test', fetch: fetcher });
    const result = await converter.convert({ bytes: new Uint8Array(8), type: 'wav' }, target, limits);
    expect(result).toEqual(LOST);
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBeLessThan(Math.ceil(cap / 1024) + 4);
  });
});
