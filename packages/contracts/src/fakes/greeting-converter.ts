// A GreetingConverter for tests (7.7 "Greetings"; 10.9 "Signed uploads" step 5). Decoding and
// encoding audio is out of scope for a fake, so it reads WAV and MP3 files only as far as their
// headers and frames, and answers with silence of the greeting's length in the format asked for.
// The files it reads and writes are real WAV and MP3 files: `encodeSilentWav` and `encodeSilentMp3`
// write them, for any test that needs a greeting upload. In memory and deterministic, with no clock.

import { isRetryableDocError } from '../documents.ts';
import type { GreetingKill } from '../suites/greeting-converter.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import {
  type GreetingConversion,
  GreetingConversionSchema,
  type GreetingConverter,
  type GreetingErrorCode,
  type GreetingLimits,
  GreetingLimitsSchema,
  type GreetingType,
} from '../vendors/greeting-converter.ts';
import { type FixtureFormat, FixtureFormatSchema } from '../vendors/voice-engine.ts';

/**
 * How each way the parser loses a greeting is reported (7.7 "Limits"; GreetingConversionSchema; Q16):
 * the timer as `processing_timeout`; the memory watchdog, and the container dying with the greeting,
 * as `internal_error`.
 */
const KILL_CODES = {
  timer: 'processing_timeout',
  watchdog: 'internal_error',
  container: 'internal_error',
} as const satisfies Record<GreetingKill, GreetingErrorCode>;

/** An MPEG audio version, as a Layer III frame header names it. */
interface MpegVersion {
  /** The header's two version bits: 3 for MPEG-1, 2 for MPEG-2, 0 for MPEG-2.5 (1 is reserved). */
  bits: number;
  /** Sample rates by the header's two-bit index (3 is reserved). */
  rates: readonly number[];
  /** Layer III bitrates in kbit/s by the header's four-bit index: 0 is free format, 15 is forbidden. */
  kbps: readonly number[];
  /** Samples in one Layer III frame. */
  samplesPerFrame: number;
  /** A frame's bytes are `bytesPerKbps × bitrate × 1000 / sample rate`, rounded down, plus the padding byte. */
  bytesPerKbps: number;
}

const MPEG_2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG_VERSIONS: readonly MpegVersion[] = [
  {
    bits: 3,
    rates: [44_100, 48_000, 32_000],
    kbps: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    samplesPerFrame: 1152,
    bytesPerKbps: 144,
  },
  { bits: 2, rates: [22_050, 24_000, 16_000], kbps: MPEG_2_KBPS, samplesPerFrame: 576, bytesPerKbps: 72 },
  { bits: 0, rates: [11_025, 12_000, 8_000], kbps: MPEG_2_KBPS, samplesPerFrame: 576, bytesPerKbps: 72 },
];

/** The bitrate of the MP3 frames the fake writes: one every MPEG version has. */
const MP3_KBPS = 32;
const ID3V2_HEADER_BYTES = 10;
const ID3V1_BYTES = 128;
const WAV_HEADER_BYTES = 44;
const UINT32_MAX = 0xffff_ffff;

/** What reading a greeting found: the length its header states (null when it states none), and the length decoding finds. */
interface Reading {
  statedMs: number | null;
  decodedMs: number;
}

/** One conversion the parser took (`FakeGreetingConverter.taken`). */
export interface TakenGreeting {
  /** The type `convert` was given: the upload's checked type (UploadRecord.checkedType). */
  type: GreetingType;
  byteLength: number;
  target: FixtureFormat;
  limits: GreetingLimits;
}

/**
 * Converts greetings the way the parser would, as far as headers and frames go:
 *
 * - The bytes decide the type (6.2; 7.7 "File checks"): a WAV starts with `RIFF` and has `WAVE` at
 *   byte 8; an MP3 starts with an ID3v2 tag (`ID3`) or an MPEG audio frame sync (11 set bits). Zero
 *   bytes are `empty_file`. Bytes of neither type, or of the other type than the one given, are
 *   `unsupported_file_type`.
 * - WAV: the chunks after `WAVE` are walked to `data`, each padded to an even size. A `fmt ` chunk of
 *   at least 16 bytes must come before it, with a channel count, sample rate, byte rate and block size
 *   above zero. The header states the data chunk's size over the byte rate; decoding finds the whole
 *   blocks the file really holds, up to that size. No `fmt ` or `data` chunk, or a chunk before `data`
 *   that runs past the end, is `corrupt_file`.
 * - MP3: an optional ID3v2 tag, skipped by the size it states, then whole MPEG Layer III frames,
 *   optionally followed by a 128-byte ID3v1 tag (`TAG`). Each frame's length comes from its bitrate,
 *   sample rate and padding bit, and it holds 1152 samples (MPEG-1) or 576 (MPEG-2 and 2.5). A tag
 *   that runs past the end, a reserved or free-format header field, a cut-off frame or bytes between
 *   frames are `corrupt_file`. The fake reads no Xing, VBRI or ID3 length frame, so an MP3's header
 *   states no length: only decoding, counting frames, finds it.
 * - Limits, checked with GreetingLimitsSchema and FixtureFormatSchema first: a request they refuse, or
 *   an MP3 target at a rate MPEG has none of, throws VendorError `invalid_request` before the parser
 *   takes the file, as the parser's endpoint would answer 400 (QUESTIONS.md Q16). A header stating
 *   more than `maxDurationMs` is `parse_limit_exceeded`, before decoding; decoding stops as soon as
 *   the audio runs past it, as `content_too_large`; decoded audio with no whole sample or frame is
 *   `empty_file`. `timeoutMs` and `memoryMb` aren't modelled: `killNext` stands in for a child the
 *   parser killed, or a greeting lost with its container.
 * - A success is silence of the decoded length in exactly the target format: a 44-byte PCM WAV header
 *   (16-bit, mono, the target's rate) and its samples; or mono MP3 frames at 32 kbit/s and the target's
 *   rate, rounded up to whole frames. `durationMs` is that clip's own length, in whole milliseconds.
 *
 * Every answer parses with GreetingConversionSchema, as the caller checks what crosses the parser's
 * process boundary (7.7 "Accepted risk"): a failure's `retryable` is `isRetryableDocError(code)`, and
 * only a kill is `killed`. `check` reads no file (13.4).
 *
 * Test controls: `killNext`, `makeUnreachable`, `failChecks`, `recover`; `taken` and `checkCount`
 * read what happened.
 */
export class FakeGreetingConverter implements GreetingConverter {
  readonly id = 'local';
  #kills: GreetingKill[] = [];
  #unreachable = false;
  #checkFailure: VendorFailureKind | null = null;
  readonly #taken: TakenGreeting[] = [];
  #checks = 0;

  async convert(
    file: { bytes: Uint8Array; type: GreetingType },
    target: FixtureFormat,
    limits: GreetingLimits,
  ): Promise<GreetingConversion> {
    if (this.#unreachable) throw this.#unreachableError();
    this.#checkRequest(target, limits);
    this.#taken.push({
      type: file.type,
      byteLength: file.bytes.byteLength,
      target: { ...target },
      limits: { ...limits },
    });
    const kill = this.#kills.shift();
    if (kill !== undefined) return failure(KILL_CODES[kill], true);
    return convertGreeting(file, target, limits.maxDurationMs);
  }

  async check(): Promise<void> {
    this.#checks += 1;
    if (this.#unreachable) throw this.#unreachableError();
    if (this.#checkFailure !== null) {
      throw new VendorError({
        kind: this.#checkFailure,
        adapter: this.id,
        message: `injected ${this.#checkFailure} health check failure`,
      });
    }
  }

  /** Test control: every conversion the parser took, oldest first. One refused before it reached the parser isn't here. */
  get taken(): TakenGreeting[] {
    return this.#taken.map((taken) => ({ ...taken, target: { ...taken.target }, limits: { ...taken.limits } }));
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#checks;
  }

  /**
   * Test control: the parser takes the next conversion's file and loses it, whatever the file (7.7
   * "Parser service"; Q16): its timer kills the child (`processing_timeout`, the default), its memory
   * watchdog kills it, or its container dies at its memory limit with the greeting (both
   * `internal_error`, as the `local` converter reports a lost container rather than throwing). Each is
   * `killed` and retryable (7.7 "Limits"). Each call plans one kill, used in order. A conversion
   * refused before it reached the parser uses none, and neither does `check`.
   */
  killNext(by: GreetingKill = 'timer'): void {
    this.#kills.push(by);
  }

  /**
   * Test control: the parser can't be reached, as a refused connection, until `recover()`: `convert`
   * and `check` throw VendorError `unavailable`, before the parser takes any file (Q16).
   */
  makeUnreachable(): void {
    this.#unreachable = true;
  }

  /** Test control: `check` throws a VendorError of this kind until `recover()`, while conversions still run (13.4). */
  failChecks(kind: VendorFailureKind = 'unavailable'): void {
    this.#checkFailure = kind;
  }

  /** Test control: cancels every planned kill and failure: the parser is reachable and healthy again. */
  recover(): void {
    this.#kills = [];
    this.#unreachable = false;
    this.#checkFailure = null;
  }

  #checkRequest(target: FixtureFormat, limits: GreetingLimits): void {
    const problems = [
      ...problemsOf('target', FixtureFormatSchema.safeParse(target)),
      ...problemsOf('limits', GreetingLimitsSchema.safeParse(limits)),
    ];
    if (problems.length === 0 && target.contentType === 'audio/mpeg' && mpegVersion(target.sampleRateHz) === null) {
      problems.push(`target: MPEG audio has no ${target.sampleRateHz} Hz sample rate`);
    }
    if (problems.length === 0) return;
    throw new VendorError({
      kind: 'invalid_request',
      adapter: this.id,
      status: 400,
      message: `request refused (${problems.join('; ')})`,
    });
  }

  #unreachableError(): VendorError {
    return new VendorError({ kind: 'unavailable', adapter: this.id, message: 'the parser is unreachable' });
  }
}

/**
 * Writes a WAV greeting of silence: 16-bit PCM with `channels` channels (default 1) at
 * `sampleRateHz`, running `durationMs`, rounded to whole samples. Its header states `statedMs`
 * (default `durationMs`) as the data chunk's size: more than `durationMs` overstates, as a cut-off
 * file or a decompression bomb does.
 */
export function encodeSilentWav(options: {
  sampleRateHz: number;
  durationMs: number;
  channels?: number;
  statedMs?: number;
}): Uint8Array {
  const { sampleRateHz, durationMs, channels = 1, statedMs = durationMs } = options;
  if (!Number.isInteger(sampleRateHz) || sampleRateHz < 1) throw new RangeError(`no WAV at ${sampleRateHz} Hz`);
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new RangeError(`no WAV of ${channels} channels`);
  }
  if (!(durationMs >= 0 && statedMs >= 0)) throw new RangeError('a WAV runs zero milliseconds or more');
  return wavFile(sampleRateHz, channels, samplesIn(durationMs, sampleRateHz), samplesIn(statedMs, sampleRateHz));
}

/**
 * Writes an MP3 greeting of silence: mono MPEG Layer III frames at 32 kbit/s and `sampleRateHz`, one
 * of the nine rates of MPEG-1, 2 and 2.5 (8000 to 48000 Hz), running `durationMs` rounded up to whole
 * frames. With `id3`, an ID3v2.3 tag comes first, as most MP3 files start.
 */
export function encodeSilentMp3(options: { sampleRateHz: number; durationMs: number; id3?: boolean }): Uint8Array {
  const { sampleRateHz, durationMs, id3 = false } = options;
  const version = mpegVersionAt(sampleRateHz);
  if (!(durationMs >= 0)) throw new RangeError('an MP3 runs zero milliseconds or more');
  return mp3File(version, sampleRateHz, framesIn(durationMs, sampleRateHz, version), id3);
}

// Reading -------------------------------------------------------------------------------------------

function convertGreeting(
  file: { bytes: Uint8Array; type: GreetingType },
  target: FixtureFormat,
  maxDurationMs: number,
): GreetingConversion {
  const { bytes } = file;
  if (bytes.length === 0) return failure('empty_file');
  const type = typeOf(bytes);
  if (type === null || type !== file.type) return failure('unsupported_file_type');
  const reading = type === 'wav' ? readWav(bytes) : readMp3(bytes, maxDurationMs);
  if (typeof reading === 'string') return failure(reading);
  if (reading.statedMs !== null && reading.statedMs > maxDurationMs) return failure('parse_limit_exceeded');
  if (reading.decodedMs === 0) return failure('empty_file');
  if (reading.decodedMs > maxDurationMs) return failure('content_too_large');
  return converted(reading.decodedMs, target);
}

/** The type the first bytes show, or null for neither. */
function typeOf(bytes: Uint8Array): GreetingType | null {
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') return 'wav';
  if (ascii(bytes, 0, 3) === 'ID3') return 'mp3';
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return 'mp3';
  return null;
}

function readWav(bytes: Uint8Array): Reading | GreetingErrorCode {
  const view = viewOf(bytes);
  let format: { byteRate: number; blockAlign: number } | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'data') {
      if (format === null) return 'corrupt_file';
      const held = Math.min(size, bytes.length - body);
      const whole = held - (held % format.blockAlign);
      return { statedMs: (size * 1000) / format.byteRate, decodedMs: (whole * 1000) / format.byteRate };
    }
    if (body + size > bytes.length) return 'corrupt_file';
    if (id === 'fmt ') {
      if (size < 16) return 'corrupt_file';
      const channels = view.getUint16(body + 2, true);
      const sampleRateHz = view.getUint32(body + 4, true);
      const byteRate = view.getUint32(body + 8, true);
      const blockAlign = view.getUint16(body + 12, true);
      if (channels === 0 || sampleRateHz === 0 || byteRate === 0 || blockAlign === 0) return 'corrupt_file';
      format = { byteRate, blockAlign };
    }
    offset = body + size + (size % 2);
  }
  return 'corrupt_file';
}

/** Counts frames until the end, or until the audio runs past `maxDurationMs`, where a capped decoder stops. */
function readMp3(bytes: Uint8Array, maxDurationMs: number): Reading | GreetingErrorCode {
  const view = viewOf(bytes);
  const tag = id3v2Length(bytes);
  if (tag === null) return 'corrupt_file';
  let offset = tag;
  let decodedMs = 0;
  while (offset < bytes.length && decodedMs <= maxDurationMs) {
    if (bytes.length - offset === ID3V1_BYTES && ascii(bytes, offset, 3) === 'TAG') break;
    const frame = mpegFrame(view, offset);
    if (frame === null || offset + frame.length > bytes.length) return 'corrupt_file';
    decodedMs += (frame.samples * 1000) / frame.sampleRateHz;
    offset += frame.length;
  }
  return { statedMs: null, decodedMs };
}

/** The bytes an ID3v2 tag at the start takes (0 without one), or null when the tag can't be read. */
function id3v2Length(bytes: Uint8Array): number | null {
  if (ascii(bytes, 0, 3) !== 'ID3') return 0;
  if (bytes.length < ID3V2_HEADER_BYTES) return null;
  let size = 0;
  for (const byte of bytes.subarray(6, ID3V2_HEADER_BYTES)) {
    if (byte >= 0x80) return null;
    size = size * 0x80 + byte;
  }
  const footer = ((bytes[5] ?? 0) & 0x10) === 0 ? 0 : ID3V2_HEADER_BYTES;
  const length = ID3V2_HEADER_BYTES + size + footer;
  return length <= bytes.length ? length : null;
}

/** The Layer III frame whose header is at `offset`, or null when there is none. */
function mpegFrame(view: DataView, offset: number): { length: number; samples: number; sampleRateHz: number } | null {
  if (offset + 4 > view.byteLength) return null;
  const header = view.getUint32(offset);
  if (header >>> 21 !== 0x7ff) return null;
  const version = MPEG_VERSIONS.find((v) => v.bits === ((header >>> 19) & 0b11));
  if (version === undefined || ((header >>> 17) & 0b11) !== 0b01) return null;
  const kbps = version.kbps[(header >>> 12) & 0b1111];
  const sampleRateHz = version.rates[(header >>> 10) & 0b11];
  if (kbps === undefined || kbps === 0 || sampleRateHz === undefined) return null;
  const padding = (header >>> 9) & 1;
  return {
    length: Math.floor((version.bytesPerKbps * kbps * 1000) / sampleRateHz) + padding,
    samples: version.samplesPerFrame,
    sampleRateHz,
  };
}

// Writing -------------------------------------------------------------------------------------------

/** A success: silence of the decoded length in exactly the target format. */
function converted(decodedMs: number, target: FixtureFormat): GreetingConversion {
  const { sampleRateHz } = target;
  let audio: Uint8Array;
  let clipMs: number;
  if (target.contentType === 'audio/wav') {
    const samples = Math.max(1, samplesIn(decodedMs, sampleRateHz));
    audio = wavFile(sampleRateHz, 1, samples, samples);
    clipMs = (samples * 1000) / sampleRateHz;
  } else {
    const version = mpegVersionAt(sampleRateHz);
    const frames = Math.max(1, framesIn(decodedMs, sampleRateHz, version));
    audio = mp3File(version, sampleRateHz, frames, false);
    clipMs = (frames * version.samplesPerFrame * 1000) / sampleRateHz;
  }
  return GreetingConversionSchema.parse({
    ok: true,
    audio,
    format: { contentType: target.contentType, sampleRateHz, channels: target.channels },
    durationMs: Math.max(1, Math.round(clipMs)),
  });
}

/** A failure with the flag 7.7 gives its code; `killed` only for a kill. */
function failure(code: GreetingErrorCode, killed = false): GreetingConversion {
  return GreetingConversionSchema.parse({ ok: false, code, retryable: isRetryableDocError(code), killed });
}

/** A canonical 44-byte PCM WAV header, 16-bit, then `samples` samples of silence; the header states `statedSamples`. */
function wavFile(sampleRateHz: number, channels: number, samples: number, statedSamples: number): Uint8Array {
  const blockAlign = channels * 2;
  const statedBytes = Math.min(statedSamples * blockAlign, UINT32_MAX - 36);
  const bytes = new Uint8Array(WAV_HEADER_BYTES + samples * blockAlign);
  const view = viewOf(bytes);
  writeAscii(bytes, 0, 'RIFF');
  view.setUint32(4, 36 + statedBytes, true);
  writeAscii(bytes, 8, 'WAVE');
  writeAscii(bytes, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(bytes, 36, 'data');
  view.setUint32(40, statedBytes, true);
  return bytes;
}

/** Mono Layer III frames of silence at 32 kbit/s: a header, then zeros (side information and main data). */
function mp3File(version: MpegVersion, sampleRateHz: number, frames: number, id3: boolean): Uint8Array {
  const frameLength = Math.floor((version.bytesPerKbps * MP3_KBPS * 1000) / sampleRateHz);
  const header =
    (0x7ff << 21) | // frame sync
    (version.bits << 19) |
    (0b01 << 17) | // Layer III
    (1 << 16) | // no CRC
    (version.kbps.indexOf(MP3_KBPS) << 12) |
    (version.rates.indexOf(sampleRateHz) << 10) |
    (0b11 << 6); // mono
  const tag = id3 ? id3v2Tag('Greeting') : new Uint8Array(0);
  const bytes = new Uint8Array(tag.length + frames * frameLength);
  bytes.set(tag);
  const view = viewOf(bytes);
  for (let i = 0; i < frames; i++) view.setUint32(tag.length + i * frameLength, header >>> 0);
  return bytes;
}

/** An ID3v2.3 tag holding a title frame (TIT2) and some padding. */
function id3v2Tag(title: string): Uint8Array {
  const frameBody = 1 + title.length; // a text encoding byte (ISO-8859-1), then the text
  const size = ID3V2_HEADER_BYTES + frameBody + 16;
  const bytes = new Uint8Array(ID3V2_HEADER_BYTES + size);
  const view = viewOf(bytes);
  writeAscii(bytes, 0, 'ID3');
  bytes.set([3, 0, 0], 3); // version 2.3.0, no flags
  bytes.set([(size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f], 6); // syncsafe
  writeAscii(bytes, 10, 'TIT2');
  view.setUint32(14, frameBody);
  writeAscii(bytes, 21, title);
  return bytes;
}

// Helpers -------------------------------------------------------------------------------------------

function mpegVersion(sampleRateHz: number): MpegVersion | null {
  return MPEG_VERSIONS.find((version) => version.rates.includes(sampleRateHz)) ?? null;
}

/** The MPEG version with this sample rate. Throws for a rate none has: the request check refuses those first. */
function mpegVersionAt(sampleRateHz: number): MpegVersion {
  const version = mpegVersion(sampleRateHz);
  if (version === null) throw new RangeError(`MPEG audio has no ${sampleRateHz} Hz sample rate`);
  return version;
}

function samplesIn(durationMs: number, sampleRateHz: number): number {
  return Math.round((durationMs * sampleRateHz) / 1000);
}

/** Whole frames for `durationMs`, rounded up; the margin keeps a length that is already whole frames from gaining one. */
function framesIn(durationMs: number, sampleRateHz: number, version: MpegVersion): number {
  return Math.ceil((durationMs * sampleRateHz) / (1000 * version.samplesPerFrame) - 1e-9);
}

type Checked =
  | { success: true }
  | { success: false; error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> } };

function problemsOf(what: string, checked: Checked): string[] {
  if (checked.success) return [];
  return checked.error.issues.map((issue) => `${[what, ...issue.path.map(String)].join('.')}: ${issue.message}`);
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function writeAscii(bytes: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
}
