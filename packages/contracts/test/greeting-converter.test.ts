// FakeGreetingConverter against its contract suite (7.7 "Greetings"; 10.9 step 5), with every
// feature, and the fake's own reading rules and test controls.

import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { encodeSilentMp3, encodeSilentWav, FakeGreetingConverter } from '../src/fakes/greeting-converter.ts';
import {
  type GreetingConverterDriver,
  type GreetingSamples,
  greetingConverterContract,
} from '../src/suites/greeting-converter.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import {
  type GreetingConversion,
  GreetingConversionSchema,
  type GreetingLimits,
  type GreetingType,
} from '../src/vendors/greeting-converter.ts';
import type { FixtureFormat } from '../src/vendors/voice-engine.ts';

/** The fake's samples: files its encoders write, with the lengths they hold. */
function fakeSamples(): GreetingSamples {
  return {
    wav: { bytes: encodeSilentWav({ sampleRateHz: 16_000, durationMs: 1_500 }), type: 'wav', durationMs: 1_500 },
    // 56 MPEG-1 frames of 36 ms, after an ID3v2 tag.
    mp3: {
      bytes: encodeSilentMp3({ sampleRateHz: 32_000, durationMs: 2_016, id3: true }),
      type: 'mp3',
      durationMs: 2_016,
    },
    // A `fmt ` chunk cut short, as by an upload that stopped.
    corruptWav: encodeSilentWav({ sampleRateHz: 16_000, durationMs: 1_000 }).slice(0, 26),
    // A frame header whose sample rate index is the reserved one.
    corruptMp3: Uint8Array.from([0xff, 0xfb, 0x1c, 0xc0, ...new Array<number>(140).fill(0)]),
    // Half a second of audio under a header that states ten minutes.
    overstated: {
      bytes: encodeSilentWav({ sampleRateHz: 8_000, durationMs: 500, statedMs: 600_000 }),
      type: 'wav',
      durationMs: 500,
      statedMs: 600_000,
    },
    // The fake's MP3 headers state no length: 125 MPEG-2 frames of 24 ms.
    understated: {
      bytes: encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 3_000 }),
      type: 'mp3',
      durationMs: 3_000,
      statedMs: null,
    },
  };
}

/** Instances the suite created and hasn't disposed of: it disposes of each one after its test (README). */
const undisposed = new Set<object>();

function tracked<S, D>(subject: S, driver: D): SuiteInstance<S, D> {
  const token = {};
  undisposed.add(token);
  return {
    subject,
    driver,
    dispose: () => {
      undisposed.delete(token);
    },
  };
}

afterAll(() => {
  expect(undisposed.size).toBe(0);
});

greetingConverterContract('FakeGreetingConverter', {
  create: () => {
    const converter = new FakeGreetingConverter();
    const driver: GreetingConverterDriver = {
      samples: fakeSamples(),
      killNext: (by) => converter.killNext(by),
      makeUnreachable: () => converter.makeUnreachable(),
    };
    return tracked(converter, driver);
  },
});

// The fake's reading rules and controls --------------------------------------------------------------

const LIMITS: GreetingLimits = { timeoutMs: 60_000, memoryMb: 512, maxDurationMs: 60_000 };
const WAV_16K: FixtureFormat = { contentType: 'audio/wav', sampleRateHz: 16_000, channels: 1 };

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));
const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** One conversion on a fresh fake, checked with the schema the caller uses. */
async function convert(
  bytes: Uint8Array,
  type: GreetingType,
  target: FixtureFormat = WAV_16K,
  limits: Partial<GreetingLimits> = {},
): Promise<GreetingConversion> {
  return GreetingConversionSchema.parse(
    await new FakeGreetingConverter().convert({ bytes, type }, target, { ...LIMITS, ...limits }),
  );
}

/** The answer without its audio, which toEqual can't print usefully. */
function outcome(result: GreetingConversion): Record<string, unknown> {
  if (!result.ok) return result;
  return { ok: true, format: result.format, durationMs: result.durationMs, bytes: result.audio.byteLength };
}

function failed(code: string, retryable = false, killed = false): Record<string, unknown> {
  return { ok: false, code, retryable, killed };
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter, status } = error as Record<string, unknown>;
    return { name, kind, adapter, status };
  }
}

/** A WAV written by hand, chunk by chunk: `fmt ` fields as given, then any other chunks. */
function wavOf(chunks: ReadonlyArray<{ id: string; body: Uint8Array; size?: number }>): Uint8Array {
  const parts = chunks.map(({ id, body, size }) => {
    const padded = new Uint8Array(8 + body.length + (body.length % 2));
    padded.set(Array.from(id, (c) => c.charCodeAt(0)));
    view(padded).setUint32(4, size ?? body.length, true);
    padded.set(body, 8);
    return padded;
  });
  const total = parts.reduce((sum, part) => sum + part.length, 12);
  const bytes = new Uint8Array(total);
  bytes.set(Array.from('RIFF', (c) => c.charCodeAt(0)));
  view(bytes).setUint32(4, total - 8, true);
  bytes.set(
    Array.from('WAVE', (c) => c.charCodeAt(0)),
    8,
  );
  let offset = 12;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function fmtBody(
  fields: { channels?: number; sampleRateHz?: number; byteRate?: number; blockAlign?: number } = {},
): Uint8Array {
  const { channels = 1, sampleRateHz = 8_000, byteRate = 16_000, blockAlign = 2 } = fields;
  const body = new Uint8Array(16);
  const v = view(body);
  v.setUint16(0, 1, true);
  v.setUint16(2, channels, true);
  v.setUint32(4, sampleRateHz, true);
  v.setUint32(8, byteRate, true);
  v.setUint16(12, blockAlign, true);
  v.setUint16(14, 16, true);
  return body;
}

describe('FakeGreetingConverter encoders', () => {
  it('writes a canonical 44-byte PCM WAV: 16-bit, the rate and channels asked for, and the length its header states', () => {
    const bytes = encodeSilentWav({ sampleRateHz: 24_000, durationMs: 250, channels: 2, statedMs: 1_000 });
    const v = view(bytes);
    expect([ascii(bytes, 0, 4), ascii(bytes, 8, 8), ascii(bytes, 36, 4)]).toEqual(['RIFF', 'WAVEfmt ', 'data']);
    expect({
      riffSize: v.getUint32(4, true),
      format: v.getUint16(20, true),
      channels: v.getUint16(22, true),
      sampleRateHz: v.getUint32(24, true),
      byteRate: v.getUint32(28, true),
      blockAlign: v.getUint16(32, true),
      bits: v.getUint16(34, true),
      dataSize: v.getUint32(40, true),
      held: bytes.length - 44,
    }).toEqual({
      riffSize: 36 + 96_000,
      format: 1,
      channels: 2,
      sampleRateHz: 24_000,
      byteRate: 96_000,
      blockAlign: 4,
      bits: 16,
      dataSize: 96_000,
      held: 24_000,
    });
  });

  it('writes MP3 frames of 32 kbit/s, mono, in the MPEG version of the rate, rounded up to whole frames, an ID3v2 tag first when asked', () => {
    // [rate, header bytes 1 and 2, frame bytes, frames for 100 ms]
    const cases = [
      [48_000, 0xfb, 0x14, 96, 5], // MPEG-1: 1152 samples, 24 ms
      [44_100, 0xfb, 0x10, 104, 4], // MPEG-1: 26.1 ms
      [32_000, 0xfb, 0x18, 144, 3], // MPEG-1: 36 ms
      [24_000, 0xf3, 0x44, 96, 5], // MPEG-2: 576 samples, 24 ms
      [22_050, 0xf3, 0x40, 104, 4], // MPEG-2: 26.1 ms
      [16_000, 0xf3, 0x48, 144, 3], // MPEG-2: 36 ms
      [12_000, 0xe3, 0x44, 192, 3], // MPEG-2.5: 48 ms
      [11_025, 0xe3, 0x40, 208, 2], // MPEG-2.5: 52.2 ms
      [8_000, 0xe3, 0x48, 288, 2], // MPEG-2.5: 72 ms
    ] as const;
    for (const [sampleRateHz, byte1, byte2, frameBytes, frames] of cases) {
      const bytes = encodeSilentMp3({ sampleRateHz, durationMs: 100 });
      expect([sampleRateHz, bytes.length]).toEqual([sampleRateHz, frames * frameBytes]);
      for (let i = 0; i < frames; i++) {
        expect([sampleRateHz, ...bytes.subarray(i * frameBytes, i * frameBytes + 4)]).toEqual([
          sampleRateHz,
          0xff,
          byte1,
          byte2,
          0xc0,
        ]);
      }
    }
    const tagged = encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 48, id3: true });
    expect(ascii(tagged, 0, 3)).toBe('ID3');
    const tagLength = 10 + ((tagged[8] ?? 0) << 7) + (tagged[9] ?? 0);
    expect([tagged.length - tagLength, tagged[tagLength], tagged[tagLength + 1]]).toEqual([2 * 96, 0xff, 0xf3]);
    expect(encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 0 })).toHaveLength(0);
  });

  it('refuses what it can not write: a rate MPEG has none of, a negative length, no channels', () => {
    expect(() => encodeSilentMp3({ sampleRateHz: 96_000, durationMs: 100 })).toThrow(RangeError);
    expect(() => encodeSilentMp3({ sampleRateHz: 24_000, durationMs: -1 })).toThrow(RangeError);
    expect(() => encodeSilentWav({ sampleRateHz: 0, durationMs: 100 })).toThrow(RangeError);
    expect(() => encodeSilentWav({ sampleRateHz: 8_000, durationMs: 100, channels: 0 })).toThrow(RangeError);
    expect(() => encodeSilentWav({ sampleRateHz: 8_000, durationMs: Number.NaN })).toThrow(RangeError);
  });
});

describe('FakeGreetingConverter reading', () => {
  it('reads a WAV length as the data size over the byte rate, the whole blocks held, and keeps a greeting exactly at the limit', async () => {
    const wav = encodeSilentWav({ sampleRateHz: 16_000, durationMs: 1_500 });
    expect(outcome(await convert(wav, 'wav', WAV_16K, { maxDurationMs: 1_500 }))).toEqual({
      ok: true,
      format: WAV_16K,
      durationMs: 1_500,
      bytes: 44 + 48_000,
    });
    expect(outcome(await convert(wav, 'wav', WAV_16K, { maxDurationMs: 1_499 }))).toEqual(
      failed('parse_limit_exceeded'),
    );
    // An odd byte after the last whole block is no sample.
    const odd = Uint8Array.from([...encodeSilentWav({ sampleRateHz: 8_000, durationMs: 1 }), 0]);
    view(odd).setUint32(40, 17, true);
    expect(outcome(await convert(odd, 'wav', { contentType: 'audio/wav', sampleRateHz: 8_000, channels: 1 }))).toEqual({
      ok: true,
      format: { contentType: 'audio/wav', sampleRateHz: 8_000, channels: 1 },
      durationMs: 1,
      bytes: 44 + 16,
    });
  });

  it('walks WAV chunks: skips others, pads odd sizes, takes stereo and other rates, and reads only what the data chunk states', async () => {
    const stereo = fmtBody({ channels: 2, sampleRateHz: 8_000, byteRate: 32_000, blockAlign: 4 });
    const samples = new Uint8Array(16_000); // 500 ms
    const bytes = wavOf([
      { id: 'LIST', body: new Uint8Array(5) },
      { id: 'fmt ', body: stereo },
      { id: 'fact', body: new Uint8Array(4) },
      { id: 'data', body: samples },
      { id: 'junk', body: new Uint8Array(30) },
    ]);
    expect(outcome(await convert(bytes, 'wav'))).toMatchObject({ ok: true, durationMs: 500 });
    // A data chunk that states less than it holds is read as stated.
    const short = wavOf([
      { id: 'fmt ', body: stereo },
      { id: 'data', body: samples, size: 3_200 },
    ]);
    expect(outcome(await convert(short, 'wav'))).toMatchObject({ ok: true, durationMs: 100 });
  });

  it('decodes what a cut-off WAV holds when its header stays within the limit, and reports the decoded length', async () => {
    const cut = encodeSilentWav({ sampleRateHz: 16_000, durationMs: 400, statedMs: 2_000 });
    expect(outcome(await convert(cut, 'wav'))).toMatchObject({ ok: true, durationMs: 400 });
    expect(outcome(await convert(cut, 'wav', WAV_16K, { maxDurationMs: 1_999 }))).toEqual(
      failed('parse_limit_exceeded'),
    );
    expect(outcome(await convert(cut, 'wav', WAV_16K, { maxDurationMs: 2_000 }))).toMatchObject({
      ok: true,
      durationMs: 400,
    });
  });

  it('fails a WAV it can not read as corrupt_file', async () => {
    const fmt = { id: 'fmt ', body: fmtBody() };
    const data = { id: 'data', body: new Uint8Array(160) };
    const corrupt = [
      wavOf([data, fmt]), // data before fmt
      wavOf([fmt]), // no data chunk
      wavOf([{ id: 'fmt ', body: fmtBody().subarray(0, 14) }, data]), // fmt too short
      wavOf([{ id: 'fmt ', body: fmtBody({ channels: 0 }) }, data]),
      wavOf([{ id: 'fmt ', body: fmtBody({ sampleRateHz: 0 }) }, data]),
      wavOf([{ id: 'fmt ', body: fmtBody({ byteRate: 0 }) }, data]),
      wavOf([{ id: 'fmt ', body: fmtBody({ blockAlign: 0 }) }, data]),
      wavOf([{ id: 'LIST', body: new Uint8Array(4), size: 400 }, fmt, data]), // a chunk past the end
      encodeSilentWav({ sampleRateHz: 8_000, durationMs: 10 }).subarray(0, 40), // cut inside the data chunk header
      Uint8Array.from(Array.from('RIFF\x04\x00\x00\x00WAVE', (c) => c.charCodeAt(0))), // nothing after WAVE
    ];
    for (const [i, bytes] of corrupt.entries()) {
      expect([i, outcome(await convert(bytes, 'wav'))]).toEqual([i, failed('corrupt_file')]);
    }
  });

  it('fails a WAV that holds no whole sample as empty_file, checking the header first', async () => {
    expect(outcome(await convert(encodeSilentWav({ sampleRateHz: 8_000, durationMs: 0 }), 'wav'))).toEqual(
      failed('empty_file'),
    );
    const promisesMore = encodeSilentWav({ sampleRateHz: 8_000, durationMs: 0, statedMs: 120_000 });
    expect(outcome(await convert(promisesMore, 'wav'))).toEqual(failed('parse_limit_exceeded'));
  });

  it('counts MP3 frames: an ID3v2 tag (with a footer too) or a frame first, an ID3v1 tag last, and a greeting exactly at the limit', async () => {
    const frames = encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 1_200 }); // 50 frames
    const tagged = encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 1_200, id3: true });
    const id3v1 = Uint8Array.from([
      ...frames,
      ...Array.from('TAG', (c) => c.charCodeAt(0)),
      ...new Array<number>(125).fill(0),
    ]);
    const footer = Uint8Array.from([
      ...Array.from('ID3', (c) => c.charCodeAt(0)),
      4,
      0,
      0x10,
      0,
      0,
      0,
      2,
      0,
      0,
      ...new Array<number>(10).fill(0),
      ...frames,
    ]);
    for (const bytes of [frames, tagged, id3v1, footer]) {
      expect(outcome(await convert(bytes, 'mp3', WAV_16K, { maxDurationMs: 1_200 }))).toEqual({
        ok: true,
        format: WAV_16K,
        durationMs: 1_200,
        bytes: 44 + 38_400,
      });
      expect(outcome(await convert(bytes, 'mp3', WAV_16K, { maxDurationMs: 1_199 }))).toEqual(
        failed('content_too_large'),
      );
    }
  });

  it('stops decoding an MP3 once it runs past the limit, as a capped decoder does, before any bad bytes after it', async () => {
    const bytes = Uint8Array.from([...encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 480 }), 1, 2, 3]);
    expect(outcome(await convert(bytes, 'mp3', WAV_16K, { maxDurationMs: 400 }))).toEqual(failed('content_too_large'));
    expect(outcome(await convert(bytes, 'mp3', WAV_16K, { maxDurationMs: 480 }))).toEqual(failed('corrupt_file'));
  });

  it('fails an MP3 it can not read as corrupt_file, and one with no frame as empty_file', async () => {
    const frame = encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 24 }); // one 96-byte frame
    const withHeader = (b1: number, b2: number): Uint8Array =>
      Uint8Array.from([0xff, b1, b2, 0xc0, ...frame.subarray(4)]);
    const corrupt = [
      withHeader(0xeb, 0x44), // reserved MPEG version
      withHeader(0xf5, 0x44), // Layer II
      withHeader(0xf7, 0x44), // Layer I
      withHeader(0xf3, 0x04), // free-format bitrate
      withHeader(0xf3, 0xf4), // forbidden bitrate
      withHeader(0xf3, 0x4c), // reserved sample rate
      frame.subarray(0, 50), // a frame cut off
      Uint8Array.from([...frame, 0, 0, 0, 0]), // bytes after the last frame
      Uint8Array.from([...Array.from('ID3', (c) => c.charCodeAt(0)), 3, 0, 0, 0, 0, 0, 0x80]), // a size that isn't syncsafe
      Uint8Array.from([...Array.from('ID3', (c) => c.charCodeAt(0)), 3, 0, 0, 0, 0, 1, 0, ...frame]), // a tag past the end
      Uint8Array.from(Array.from('ID3\x03\x00', (c) => c.charCodeAt(0))), // a tag header cut off
    ];
    for (const [i, bytes] of corrupt.entries()) {
      expect([i, outcome(await convert(bytes, 'mp3'))]).toEqual([i, failed('corrupt_file')]);
    }
    const tagOnly = encodeSilentMp3({ sampleRateHz: 24_000, durationMs: 0, id3: true });
    expect(outcome(await convert(tagOnly, 'mp3'))).toEqual(failed('empty_file'));
  });

  it('takes the type from the bytes: a declared type that is neither WAV nor MP3 is unsupported_file_type', async () => {
    const wav = encodeSilentWav({ sampleRateHz: 8_000, durationMs: 100 });
    expect(outcome(await convert(wav, 'ogg' as GreetingType))).toEqual(failed('unsupported_file_type'));
    expect(outcome(await convert(wav.subarray(0, 11), 'wav'))).toEqual(failed('unsupported_file_type'));
  });

  it('writes the clip in the target rate: a WAV header naming it, or MP3 frames of its MPEG version', async () => {
    const wav = encodeSilentWav({ sampleRateHz: 16_000, durationMs: 1_000 });
    const result = await convert(wav, 'wav', { contentType: 'audio/wav', sampleRateHz: 22_050, channels: 1 });
    if (!result.ok) throw new Error(result.code);
    expect([view(result.audio).getUint32(24, true), view(result.audio).getUint32(40, true)]).toEqual([22_050, 44_100]);
    for (const [sampleRateHz, byte1, durationMs] of [
      [8_000, 0xe3, 1_008], // 14 frames of 72 ms
      [22_050, 0xf3, 1_019], // 39 frames of 26.1 ms
      [48_000, 0xfb, 1_008], // 42 frames of 24 ms
    ] as const) {
      const mp3 = await convert(wav, 'wav', { contentType: 'audio/mpeg', sampleRateHz, channels: 1 });
      if (!mp3.ok) throw new Error(mp3.code);
      expect([sampleRateHz, mp3.audio[1], mp3.durationMs]).toEqual([sampleRateHz, byte1, durationMs]);
    }
  });

  it('keeps an MP3 of whole frames whole when converting it to MP3 at its own rate', async () => {
    const mp3 = encodeSilentMp3({ sampleRateHz: 44_100, durationMs: 1_000 }); // 39 frames
    const result = await convert(mp3, 'mp3', { contentType: 'audio/mpeg', sampleRateHz: 44_100, channels: 1 });
    expect(outcome(result)).toEqual({
      ok: true,
      format: { contentType: 'audio/mpeg', sampleRateHz: 44_100, channels: 1 },
      durationMs: 1_019,
      bytes: mp3.length,
    });
  });
});

describe('FakeGreetingConverter controls', () => {
  const wav = encodeSilentWav({ sampleRateHz: 8_000, durationMs: 200 });
  const file = { bytes: wav, type: 'wav' as const };

  it('refuses limits or a target the schemas refuse, and an MP3 target MPEG has no rate for, as invalid_request before taking the file (Q16)', async () => {
    const converter = new FakeGreetingConverter();
    converter.killNext();
    const refused: Array<[FixtureFormat, GreetingLimits]> = [
      [WAV_16K, { ...LIMITS, timeoutMs: 0 }],
      [WAV_16K, { ...LIMITS, memoryMb: 1.5 }],
      [WAV_16K, { ...LIMITS, maxDurationMs: -1 }],
      [WAV_16K, { ...LIMITS, retries: 2 } as GreetingLimits],
      [{ ...WAV_16K, channels: 2 } as unknown as FixtureFormat, LIMITS],
      [{ ...WAV_16K, contentType: 'audio/ogg' } as unknown as FixtureFormat, LIMITS],
      [{ contentType: 'audio/mpeg', sampleRateHz: 96_000, channels: 1 }, LIMITS],
    ];
    for (const [target, limits] of refused) {
      expect(await rejection(converter.convert(file, target, limits))).toEqual({
        name: 'VendorError',
        kind: 'invalid_request',
        adapter: 'local',
        status: 400,
      });
    }
    await expect(converter.convert(file, WAV_16K, { ...LIMITS, timeoutMs: 0 })).rejects.toThrow(/limits\.timeoutMs/);
    expect(converter.taken).toEqual([]);
    // The kill is still planned: no refused request reached the parser.
    expect(await converter.convert(file, WAV_16K, LIMITS)).toEqual(failed('processing_timeout', true, true));
  });

  it('loses the next conversions it takes, in order and whatever the file: its timer or watchdog kills the child, or its container dies with the greeting; check uses none (Q16)', async () => {
    const converter = new FakeGreetingConverter();
    // Codes in an order that reads differently backwards, so a kill used out of order shows.
    converter.killNext('watchdog');
    converter.killNext('container');
    converter.killNext();
    await converter.check();
    expect(await converter.convert({ bytes: new Uint8Array(0), type: 'mp3' }, WAV_16K, LIMITS)).toEqual(
      failed('internal_error', true, true),
    );
    expect(await converter.convert(file, WAV_16K, LIMITS)).toEqual(failed('internal_error', true, true));
    expect(await converter.convert(file, WAV_16K, LIMITS)).toEqual(failed('processing_timeout', true, true));
    expect((await converter.convert(file, WAV_16K, LIMITS)).ok).toBe(true);
    expect(converter.taken.map((taken) => [taken.type, taken.byteLength])).toEqual([
      ['mp3', 0],
      ['wav', wav.length],
      ['wav', wav.length],
      ['wav', wav.length],
    ]);
  });

  it('throws unavailable while unreachable, before taking any file or using a kill, until recover cancels both', async () => {
    const converter = new FakeGreetingConverter();
    converter.makeUnreachable();
    converter.killNext('watchdog');
    const unavailable = { name: 'VendorError', kind: 'unavailable', adapter: 'local', status: undefined };
    expect(await rejection(converter.convert(file, WAV_16K, LIMITS))).toEqual(unavailable);
    expect(await rejection(converter.check())).toEqual(unavailable);
    expect(converter.taken).toEqual([]);
    converter.recover();
    expect((await converter.convert(file, WAV_16K, LIMITS)).ok).toBe(true);
    await converter.check();
    expect(converter.taken).toEqual([{ type: 'wav', byteLength: wav.length, target: WAV_16K, limits: LIMITS }]);
  });

  it('fails its health check as asked while conversions still run, counts every check, and recovers (13.4)', async () => {
    const converter = new FakeGreetingConverter();
    await converter.check();
    converter.failChecks('timeout');
    expect(await rejection(converter.check())).toEqual({
      name: 'VendorError',
      kind: 'timeout',
      adapter: 'local',
      status: undefined,
    });
    expect((await converter.convert(file, WAV_16K, LIMITS)).ok).toBe(true);
    converter.failChecks();
    expect(await rejection(converter.check())).toMatchObject({ kind: 'unavailable' });
    converter.recover();
    await converter.check();
    expect(converter.checkCount).toBe(4);
  });

  it('records what each conversion it took was asked, as copies', async () => {
    const converter = new FakeGreetingConverter();
    const mp3Target: FixtureFormat = { contentType: 'audio/mpeg', sampleRateHz: 24_000, channels: 1 };
    await converter.convert(file, mp3Target, LIMITS);
    const taken = converter.taken;
    expect(taken).toEqual([{ type: 'wav', byteLength: wav.length, target: mp3Target, limits: LIMITS }]);
    const [first] = taken;
    if (first !== undefined) first.limits.maxDurationMs = 1;
    expect(converter.taken[0]?.limits.maxDurationMs).toBe(LIMITS.maxDurationMs);
  });
});
