// The GreetingConverter contract (7.7 "Greetings"; 10.9 "Signed uploads" step 5; QUESTIONS.md Q16).
// W1-PARSE's `local` converter passes it with real WAV and MP3 files, and so does
// FakeGreetingConverter with the files its encoders write.
//
// The suite uses only the interface and the driver of the subject's parser side: the samples it
// converts, which only the implementation's own fixture files can give, because what a decoder can
// read is its own; and the failures it can inject, which are optional features. `options.create()`
// returns a fresh converter and its driver for every test. Every answer must parse with
// GreetingConversionSchema, because it crosses the parser's process boundary (7.7 "Accepted risk"):
// a failure's `retryable` is the flag 7.7 gives its code, and only a kill is `killed`. A success is
// in exactly the format asked for, starts as a file of that type does, and runs as long as the
// greeting, within DURATION_TOLERANCE_MS.

import { describe, expect } from '@devresponse/voice-testing';
import { PARSER_LIMITS } from '../constants.ts';
import { isRetryableDocError } from '../documents.ts';
import {
  type GreetingConversion,
  GreetingConversionSchema,
  type GreetingConverter,
  type GreetingErrorCode,
  type GreetingLimits,
  type GreetingType,
  isTargetFormat,
} from '../vendors/greeting-converter.ts';
import type { FixtureFormat } from '../vendors/voice-engine.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs a driver method
 * an implementation may be unable to give; one that can't lists the feature in `skip`, and its tests
 * are reported as skipped.
 * - `kills`: `killNext`, so that the parser loses the next conversion's file: its timer or memory
 *   watchdog kills the child, or its container dies with it (7.7 "Parser service", "Limits"), as the
 *   extractor suite's feature of that name.
 * - `unreachable`: `makeUnreachable`, so that the parser can't be reached before it takes a file
 *   (GreetingConverter.convert; Q16).
 */
export type GreetingConverterFeature = 'kills' | 'unreachable';

/**
 * How the parser loses a greeting it took (7.7 "Parser service"), as DocumentExtractorKill: its timer
 * kills the child (`timer`), its memory watchdog kills it (`watchdog`), or its container dies at its
 * memory limit, the backstop, and the greeting with it (`container`).
 */
export type GreetingKill = 'timer' | 'watchdog' | 'container';

/** A greeting file the driver supplies, and what it holds. */
export interface GreetingSample {
  bytes: Uint8Array;
  /** What the bytes really are, and the type the suite declares for them. */
  type: GreetingType;
  /** How long its audio runs, in milliseconds, as decoding it finds. */
  durationMs: number;
}

/**
 * Files only the implementation can give, because what its decoder can read is its own: real WAV and
 * MP3 files for `local`, the files FakeGreetingConverter's encoders write for the fake. The suite
 * writes empty files, a WAV with no samples, and files of other types itself.
 */
export interface GreetingSamples {
  /** A valid WAV greeting of one to ten seconds whose header states its length: a data chunk of known size. */
  wav: GreetingSample;
  /** A valid MP3 greeting of one to ten seconds: an optional ID3v2 tag, then directly its frames. */
  mp3: GreetingSample;
  /** Bytes that start as a WAV does (`RIFF`, then `WAVE`) but that the decoder can't read, such as a `fmt ` chunk cut short. */
  corruptWav: Uint8Array;
  /** Bytes that start as an MP3 does (an ID3v2 tag or a frame sync) but that the decoder can't read, such as a frame header with a reserved sample rate. */
  corruptMp3: Uint8Array;
  /**
   * A greeting whose header states it runs `statedMs`, more than twice DURATION_TOLERANCE_MS longer
   * than its audio, as a cut-off file or a decompression bomb does: such as a WAV whose data chunk
   * states more bytes than the file holds. The suite sets `maxDurationMs` between the two, so only a
   * check before decoding refuses it.
   */
  overstated: GreetingSample & { statedMs: number };
  /**
   * A greeting whose length only decoding finds: nothing the subject checks before decoding (a
   * header's length, an estimate from the file's size) shows it runs more than `statedMs`, or
   * anything at all when null, while its audio runs `durationMs`, more than twice
   * DURATION_TOLERANCE_MS longer. Such as an MP3 with no Xing, VBRI or ID3 length frame, for a subject
   * that reads lengths from headers only. The suite sets `maxDurationMs` between the two, where it
   * fails, then above `durationMs`, where it converts at the length decoding finds.
   */
  understated: GreetingSample & { statedMs: number | null };
}

/**
 * What greetingConverterContract needs beyond GreetingConverter, bound to the subject: the samples,
 * and the failures it injects, each of which belongs to a GreetingConverterFeature. A method may
 * return a promise, which the suite awaits; its result is not used.
 */
export interface GreetingConverterDriver {
  readonly samples: GreetingSamples;
  /**
   * Feature `kills`: the parser takes the next conversion's file and loses it, whatever the file, in
   * the way `by` names (GreetingKill; 7.7 "Parser service"). For `container`, the parser's container
   * dies after it took the file, so the connection the subject sent the file on drops.
   */
  killNext?(by: GreetingKill): unknown;
  /**
   * Feature `unreachable`: the parser can't be reached for the rest of the test, as when the
   * connection is refused: no file reaches it, and `check` fails.
   */
  makeUnreachable?(): unknown;
}

/** How greetingConverterContract reaches the converter under test, and the features it can't support. */
export interface GreetingConverterContractOptions extends SkipOption<GreetingConverterFeature> {
  /** A fresh converter and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<GreetingConverter, GreetingConverterDriver>;
  /** The limits every conversion runs under, unless a test sets `maxDurationMs`. Default DEFAULT_LIMITS. */
  limits?: Partial<GreetingLimits>;
  /** Milliseconds allowed per test, for a parser that starts a child for each file. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<GreetingConverter, GreetingConverterDriver>;
type GreetingFile = Parameters<GreetingConverter['convert']>[0];

/**
 * The limits a conversion runs under unless the test says otherwise. The design gives no numbers for
 * audio beyond the 5 MB upload cap (QUESTIONS.md Q16): these borrow 7.7's 60 s per document and
 * 512 MB per child (PARSER_LIMITS), and keep greetings of up to 60 s.
 */
const DEFAULT_LIMITS: GreetingLimits = {
  timeoutMs: PARSER_LIMITS.DOCUMENT_TIMEOUT_MS,
  memoryMb: PARSER_LIMITS.CHILD_MEMORY_MIN_BYTES / 1_000_000,
  maxDurationMs: 60_000,
};

/**
 * How far a clip's length may be from the greeting's: an MP3 frame holds 24 or 26 ms at the suite's
 * MP3 rates, and an encoder adds a delay and padding of a few frames.
 */
const DURATION_TOLERANCE_MS = 200;

/** Formats an engine may play clips in (EngineCapabilities.fixtureFormat): WAV and MP3, each at two sample rates or more. */
const TARGETS: readonly FixtureFormat[] = [
  { contentType: 'audio/wav', sampleRateHz: 8_000, channels: 1 },
  { contentType: 'audio/wav', sampleRateHz: 16_000, channels: 1 },
  { contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 },
  { contentType: 'audio/mpeg', sampleRateHz: 24_000, channels: 1 },
  { contentType: 'audio/mpeg', sampleRateHz: 44_100, channels: 1 },
];
const WAV_TARGET: FixtureFormat = { contentType: 'audio/wav', sampleRateHz: 16_000, channels: 1 };
const TYPE_OF: Readonly<Record<FixtureFormat['contentType'], GreetingType>> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
};
/**
 * Each way the parser loses a greeting, and the code it is reported with: `processing_timeout` for the
 * timer, `internal_error` for the watchdog and for a greeting lost with its container
 * (GreetingConversionSchema; Q16), as the extractor suite's KILLS.
 */
const KILLS: ReadonlyArray<{ by: GreetingKill; code: GreetingErrorCode; what: string }> = [
  { by: 'timer', code: 'processing_timeout', what: "the parser's timer killed" },
  { by: 'watchdog', code: 'internal_error', what: "the parser's memory watchdog killed" },
  { by: 'container', code: 'internal_error', what: 'the parser lost with its container' },
];

const latin1 = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0));
const bytesOf = (...parts: ReadonlyArray<ArrayLike<number>>): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)));
const zeros = (n: number): number[] => new Array<number>(n).fill(0);

/** Files of other types, as an owner might upload by mistake, or a RIFF file that isn't a WAV. */
const FOREIGN_FILES: ReadonlyArray<{ what: string; bytes: Uint8Array }> = [
  { what: 'an Ogg file', bytes: bytesOf(latin1('OggS'), [0, 2], zeros(58)) },
  { what: 'a FLAC file', bytes: bytesOf(latin1('fLaC'), [0, 0, 0, 0x22], zeros(56)) },
  { what: 'an MP4 audio file', bytes: bytesOf([0, 0, 0, 0x20], latin1('ftypM4A '), zeros(52)) },
  {
    what: 'a RIFF file that is no WAV',
    bytes: bytesOf(latin1('RIFF'), [0x34, 0, 0, 0], latin1('AVI LIST'), zeros(48)),
  },
  { what: 'a PDF', bytes: bytesOf(latin1('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n')) },
  { what: 'plain text', bytes: bytesOf(latin1('Hello, you have reached the clinic. Please leave a message.')) },
];

/** A canonical 44-byte PCM WAV header, 16-bit mono at 16 kHz, whose data chunk is empty: no audio in it. */
const WAV_WITHOUT_SAMPLES = bytesOf(
  latin1('RIFF'),
  [36, 0, 0, 0],
  latin1('WAVEfmt '),
  [16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3e, 0, 0, 0, 0x7d, 0, 0, 2, 0, 16, 0],
  latin1('data'),
  [0, 0, 0, 0],
);

export function greetingConverterContract(name: string, options: GreetingConverterContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /** One test with a fresh instance, disposed of after it; reported as skipped when its feature is in `skip`. */
  const test = (
    title: string,
    body: (instance: Instance) => Promise<void>,
    feature: GreetingConverterFeature | null = null,
  ): void => {
    testOrSkip(
      options.skip,
      feature,
      title,
      async () => {
        const instance = await options.create();
        try {
          await body(instance);
        } finally {
          await instance.dispose?.();
        }
      },
      timeout,
    );
  };
  const limits = (maxDurationMs?: number): GreetingLimits => ({
    ...DEFAULT_LIMITS,
    ...options.limits,
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
  });

  describe(`GreetingConverter contract: ${name}`, () => {
    test('has the id local: greetings are converted on our own parser (7.7 "Greetings")', async ({ subject }) => {
      expect(subject.id).toBe('local');
    });

    for (const input of ['wav', 'mp3'] as const) {
      for (const target of TARGETS) {
        test(`converts the ${input.toUpperCase()} greeting to ${target.contentType} at ${target.sampleRateHz} Hz: exactly that format, the first bytes of that type, and the greeting's length (7.7 "Greetings"; 10.9 step 5)`, async ({
          subject,
          driver,
        }) => {
          const sample = driver.samples[input];
          expectClip(await convert(subject, sample, target, limits()), target, sample.durationMs);
        });
      }
    }

    test('reads an MP3 that starts with an ID3v2 tag and one that starts with a frame: the bytes decide the type (6.2; 7.7 "File checks")', async ({
      subject,
      driver,
    }) => {
      const { mp3 } = driver.samples;
      for (const bytes of [withId3v2Tag(mp3.bytes), withoutId3v2Tag(mp3.bytes)]) {
        expectClip(await convert(subject, { bytes, type: 'mp3' }, WAV_TARGET, limits()), WAV_TARGET, mp3.durationMs);
      }
    });

    test('keeps a WAV greeting exactly as long as maxDurationMs: the limit is the longest greeting kept (GreetingLimits; 7.7 "Limits")', async ({
      subject,
      driver,
    }) => {
      const { wav } = driver.samples;
      const result = await convert(subject, wav, WAV_TARGET, limits(Math.ceil(wav.durationMs)));
      expectClip(result, WAV_TARGET, wav.durationMs);
    });

    test('fails a WAV given as MP3, and an MP3 given as WAV, as unsupported_file_type, final: the bytes decide the type (6.2; 7.7 "File checks")', async ({
      subject,
      driver,
    }) => {
      const { wav, mp3 } = driver.samples;
      expectFailure(
        await convert(subject, { bytes: wav.bytes, type: 'mp3' }, WAV_TARGET, limits()),
        'unsupported_file_type',
      );
      expectFailure(
        await convert(subject, { bytes: mp3.bytes, type: 'wav' }, WAV_TARGET, limits()),
        'unsupported_file_type',
      );
    });

    for (const foreign of FOREIGN_FILES) {
      test(`fails ${foreign.what} as unsupported_file_type, final, whatever type it was given as (7.7 "File checks")`, async ({
        subject,
      }) => {
        for (const type of ['wav', 'mp3'] as const) {
          expectFailure(
            await convert(subject, { bytes: foreign.bytes, type }, WAV_TARGET, limits()),
            'unsupported_file_type',
          );
        }
      });
    }

    test('fails an empty file as empty_file, final (7.7 "Errors")', async ({ subject }) => {
      for (const type of ['wav', 'mp3'] as const) {
        expectFailure(await convert(subject, { bytes: new Uint8Array(0), type }, WAV_TARGET, limits()), 'empty_file');
      }
    });

    test('fails a WAV with no samples as empty_file, final: there is no audio in it (GreetingErrorCodeSchema)', async ({
      subject,
    }) => {
      const file: GreetingFile = { bytes: WAV_WITHOUT_SAMPLES, type: 'wav' };
      expectFailure(await convert(subject, file, WAV_TARGET, limits()), 'empty_file');
    });

    for (const type of ['wav', 'mp3'] as const) {
      test(`fails ${type === 'wav' ? 'a WAV' : 'an MP3'} the decoder can't read as corrupt_file, final (7.7 "Errors")`, async ({
        subject,
        driver,
      }) => {
        const bytes = type === 'wav' ? driver.samples.corruptWav : driver.samples.corruptMp3;
        expectFailure(await convert(subject, { bytes, type }, WAV_TARGET, limits()), 'corrupt_file');
      });
    }

    test('fails a greeting longer than maxDurationMs as parse_limit_exceeded or content_too_large, final (7.7 "Limits")', async ({
      subject,
      driver,
    }) => {
      for (const sample of [driver.samples.wav, driver.samples.mp3]) {
        const result = await convert(
          subject,
          sample,
          WAV_TARGET,
          limits(Math.max(1, Math.floor(sample.durationMs / 2))),
        );
        if (result.ok) {
          throw new Error(`a ${sample.type} greeting of ${sample.durationMs} ms passed a limit half as long`);
        }
        expect(['parse_limit_exceeded', 'content_too_large']).toContain(result.code);
        expect(result).toEqual({ ok: false, code: result.code, retryable: false, killed: false });
      }
    });

    test('fails a greeting whose header states more than maxDurationMs as parse_limit_exceeded, final, before decoding it, even when its audio is shorter (7.7 "Limits")', async ({
      subject,
      driver,
    }) => {
      const { overstated } = driver.samples;
      if (!(overstated.statedMs - overstated.durationMs > 2 * DURATION_TOLERANCE_MS)) {
        throw new Error(`samples.overstated must state more than ${2 * DURATION_TOLERANCE_MS} ms beyond its audio`);
      }
      const limit = Math.floor((overstated.durationMs + overstated.statedMs) / 2);
      expectFailure(await convert(subject, overstated, WAV_TARGET, limits(limit)), 'parse_limit_exceeded');
    });

    test('fails a greeting whose length only decoding finds, past maxDurationMs, as content_too_large, final; under a limit it fits, converts it at that length (7.7 "Limits")', async ({
      subject,
      driver,
    }) => {
      const { understated } = driver.samples;
      const stated = understated.statedMs ?? 0;
      if (!(understated.durationMs - stated > 2 * DURATION_TOLERANCE_MS)) {
        throw new Error(`samples.understated must run more than ${2 * DURATION_TOLERANCE_MS} ms beyond what it states`);
      }
      const limit = Math.max(1, Math.floor((stated + understated.durationMs) / 2));
      expectFailure(await convert(subject, understated, WAV_TARGET, limits(limit)), 'content_too_large');
      const fits = Math.ceil(understated.durationMs + DURATION_TOLERANCE_MS);
      expectClip(await convert(subject, understated, WAV_TARGET, limits(fits)), WAV_TARGET, understated.durationMs);
    });

    for (const { by, code, what } of KILLS) {
      test(
        `reports a conversion ${what} as a killed ${code}, retryable and never thrown, each time, so the caller can count kills per greeting (PARSER_LIMITS.KILLS_BEFORE_FAILURE), and the next try converts the greeting (7.7 "Parser service", "Limits"; GreetingConverter.convert; Q16)`,
        async ({ subject, driver }) => {
          const killNext = driverMethod(driver, 'killNext');
          const { wav } = driver.samples;
          for (let kill = 1; kill <= PARSER_LIMITS.KILLS_BEFORE_FAILURE; kill++) {
            await killNext(by);
            expect(await convert(subject, wav, WAV_TARGET, limits())).toEqual({
              ok: false,
              code,
              retryable: true,
              killed: true,
            });
          }
          expectClip(await convert(subject, wav, WAV_TARGET, limits()), WAV_TARGET, wav.durationMs);
        },
        'kills',
      );
    }

    test(
      "throws a VendorError unavailable, never a GreetingConversion, when the parser can't be reached before it takes the file (GreetingConverter.convert; Q16)",
      async ({ subject, driver }) => {
        await driverMethod(driver, 'makeUnreachable')();
        const file: GreetingFile = { bytes: driver.samples.wav.bytes.slice(), type: 'wav' };
        expect(await rejection(subject.convert(file, { ...WAV_TARGET }, limits()))).toEqual({
          name: 'VendorError',
          kind: 'unavailable',
          adapter: subject.id,
        });
      },
      'unreachable',
    );

    test('refuses limits GreetingLimitsSchema rejects and a target FixtureFormatSchema rejects, as a VendorError invalid_request, before reading the file (GreetingConverter.convert; Q16)', async ({
      subject,
      driver,
    }) => {
      const file = (): GreetingFile => ({ bytes: driver.samples.wav.bytes.slice(), type: 'wav' });
      const invalid = { name: 'VendorError', kind: 'invalid_request', adapter: subject.id };
      const refusedLimits: GreetingLimits[] = [
        { ...limits(), timeoutMs: 0 },
        { ...limits(), memoryMb: 1.5 },
        { ...limits(), maxDurationMs: -1 },
        { ...limits(), retries: 3 } as GreetingLimits,
      ];
      for (const bad of refusedLimits) {
        expect(await rejection(subject.convert(file(), { ...WAV_TARGET }, bad))).toEqual(invalid);
      }
      const refusedTargets = [
        { contentType: 'audio/mpeg', sampleRateHz: 96_000, channels: 1 },
        { contentType: 'audio/ogg', sampleRateHz: 24_000, channels: 1 },
        { contentType: 'audio/wav', sampleRateHz: 16_000, channels: 2 },
        { contentType: 'audio/wav', sampleRateHz: 0, channels: 1 },
      ] as unknown as FixtureFormat[];
      for (const bad of refusedTargets) {
        expect(await rejection(subject.convert(file(), bad, limits()))).toEqual(invalid);
      }
    });

    test('check resolves while the parser answers (13.4)', async ({ subject }) => {
      expect(await subject.check()).toBeUndefined();
    });

    test(
      "check throws a VendorError unavailable when the parser can't be reached (13.4)",
      async ({ subject, driver }) => {
        await driverMethod(driver, 'makeUnreachable')();
        expect(await rejection(subject.check())).toEqual({
          name: 'VendorError',
          kind: 'unavailable',
          adapter: subject.id,
        });
      },
      'unreachable',
    );
  });
}

/**
 * One conversion, checked as the caller checks what crosses the parser's process boundary (7.7
 * "Accepted risk"): it parses with GreetingConversionSchema, so a failure's `retryable` is the flag
 * 7.7 gives its code and only a kill is `killed`. The subject gets copies, so it can't change a sample.
 */
async function convert(
  subject: GreetingConverter,
  file: GreetingFile,
  target: FixtureFormat,
  limits: GreetingLimits,
): Promise<GreetingConversion> {
  const result = await subject.convert({ bytes: file.bytes.slice(), type: file.type }, { ...target }, limits);
  const parsed = GreetingConversionSchema.safeParse(result);
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`);
  expect(problems).toEqual([]);
  return result;
}

/** Asserts a failure with its code and the flag 7.7 gives it: not a kill. */
function expectFailure(result: GreetingConversion, code: GreetingErrorCode): void {
  expect(result).toEqual({ ok: false, code, retryable: isRetryableDocError(code), killed: false });
}

/**
 * Asserts a clip in exactly the target format (the caller refuses anything else), whose first bytes
 * are of the target's type (the caller checks them before storing it, 10.9), whose own header or
 * frames carry the target's sample rate and channels, and which runs as long as the greeting.
 */
function expectClip(result: GreetingConversion, target: FixtureFormat, greetingMs: number): void {
  if (!result.ok) throw new Error(`expected a clip, got ${result.code}`);
  expect(result.format).toEqual(target);
  expect(isTargetFormat(result.format, target)).toBe(true);
  expect(typeOfFirstBytes(result.audio)).toBe(TYPE_OF[target.contentType]);
  const clip = target.contentType === 'audio/wav' ? wavClip(result.audio) : mp3Clip(result.audio);
  if (clip === null) throw new Error(`the clip's ${target.contentType} header can't be read`);
  expect({ sampleRateHz: clip.sampleRateHz, channels: clip.channels }).toEqual({
    sampleRateHz: target.sampleRateHz,
    channels: target.channels,
  });
  expectNear('durationMs', result.durationMs, greetingMs);
  expectNear("the clip's own length", clip.durationMs, result.durationMs);
}

function expectNear(what: string, actualMs: number, expectedMs: number): void {
  if (Math.abs(actualMs - expectedMs) > DURATION_TOLERANCE_MS) {
    throw new Error(`${what} is ${actualMs} ms: more than ${DURATION_TOLERANCE_MS} ms from ${expectedMs} ms`);
  }
}

// Reading clips: as much of WAV and MP3 as the checks need ------------------------------------------

interface ClipHeader {
  sampleRateHz: number;
  channels: number;
  durationMs: number;
}

/** The type a file's first bytes show, as an upload's are checked (10.9 step 4): WAV, MP3, or null. */
function typeOfFirstBytes(bytes: Uint8Array): GreetingType | null {
  if (text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 4) === 'WAVE') return 'wav';
  if (text(bytes, 0, 3) === 'ID3') return 'mp3';
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return 'mp3';
  return null;
}

/** A WAV's format and length: its chunks walked to `fmt ` and `data`; a data size past the end (as streamed) counts the bytes held. */
function wavClip(bytes: Uint8Array): ClipHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: { sampleRateHz: number; channels: number; byteRate: number } | null = null;
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const id = text(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ' && size >= 16 && offset + 24 <= bytes.length) {
      format = {
        channels: view.getUint16(offset + 10, true),
        sampleRateHz: view.getUint32(offset + 12, true),
        byteRate: view.getUint32(offset + 16, true),
      };
    }
    if (id === 'data') {
      if (format === null || format.byteRate === 0) return null;
      const held = Math.min(size, bytes.length - offset - 8);
      return {
        sampleRateHz: format.sampleRateHz,
        channels: format.channels,
        durationMs: (held * 1000) / format.byteRate,
      };
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

const MPEG_RATES: Readonly<Record<number, readonly number[]>> = {
  3: [44_100, 48_000, 32_000],
  2: [22_050, 24_000, 16_000],
  0: [11_025, 12_000, 8_000],
};
const MPEG_1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG_2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** An MP3's format and length: after any ID3v2 tag, its Layer III frames up to the first that doesn't parse. */
function mp3Clip(bytes: Uint8Array): ClipHeader | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let first: { sampleRateHz: number; channels: number } | null = null;
  let durationMs = 0;
  for (let offset = id3v2TagLength(bytes); offset + 4 <= bytes.length; ) {
    const header = view.getUint32(offset);
    const versionBits = (header >>> 19) & 0b11;
    const sampleRateHz = MPEG_RATES[versionBits]?.[(header >>> 10) & 0b11];
    const kbps = (versionBits === 3 ? MPEG_1_KBPS : MPEG_2_KBPS)[(header >>> 12) & 0b1111];
    if (header >>> 21 !== 0x7ff || ((header >>> 17) & 0b11) !== 0b01) break;
    if (sampleRateHz === undefined || kbps === undefined || kbps === 0) break;
    const samples = versionBits === 3 ? 1152 : 576;
    const length = Math.floor(((versionBits === 3 ? 144 : 72) * kbps * 1000) / sampleRateHz) + ((header >>> 9) & 1);
    if (offset + length > bytes.length) break;
    first ??= { sampleRateHz, channels: ((header >>> 6) & 0b11) === 0b11 ? 1 : 2 };
    durationMs += (samples * 1000) / sampleRateHz;
    offset += length;
  }
  return first === null ? null : { ...first, durationMs };
}

/** The bytes of an ID3v2 tag at the start, by its syncsafe size and footer flag: 0 without one. */
function id3v2TagLength(bytes: Uint8Array): number {
  if (text(bytes, 0, 3) !== 'ID3' || bytes.length < 10) return 0;
  let size = 0;
  for (const byte of bytes.subarray(6, 10)) size = size * 0x80 + (byte & 0x7f);
  return 10 + size + (((bytes[5] ?? 0) & 0x10) === 0 ? 0 : 10);
}

/** The MP3 with an ID3v2.3 tag in front (a title frame and padding), unless it has one already. */
function withId3v2Tag(mp3: Uint8Array): Uint8Array {
  if (id3v2TagLength(mp3) > 0) return mp3.slice();
  const title = latin1('Greeting');
  const frame = bytesOf(latin1('TIT2'), [0, 0, 0, 1 + title.length, 0, 0, 0], title);
  const size = frame.length + 16;
  const header = bytesOf(
    latin1('ID3'),
    [3, 0, 0],
    [(size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f],
  );
  return bytesOf(header, frame, zeros(16), mp3);
}

/** The MP3 without the ID3v2 tag it starts with, so that it starts with a frame. */
function withoutId3v2Tag(mp3: Uint8Array): Uint8Array {
  return mp3.slice(id3v2TagLength(mp3));
}

function text(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
