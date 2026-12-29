// Greeting audio (7.7 "Greetings"; 10.9 step 5; contracts Q16, Q182, Q201): a WAV or MP3 upload,
// opened only here, becomes a clip in the format an engine plays (`FixtureFormat`): mono, at the
// target's sample rate, as 16-bit PCM WAV or as MP3.
//
// - The bytes decide the type: a WAV starts with `RIFF` and has `WAVE` at byte 8; an MP3 starts with
//   an ID3v2 tag or an MPEG audio frame sync. Bytes of the other type, or of neither, are
//   `unsupported_file_type`, never converted as what they turn out to be.
// - Before decoding: a length the file states (a WAV's data chunk over its byte rate; an MP3's Xing,
//   Info or VBRI frame count) over `maxDurationMs` is `parse_limit_exceeded`, even when the file
//   holds less, as a cut-off file or a bomb may.
// - Decoding stops as soon as the audio runs past `maxDurationMs`: `content_too_large`. A readable
//   file with no audio is `empty_file`; one the reader can't follow is `corrupt_file`.
// - MP3 is decoded by mpg123 (WebAssembly, `mpg123-decoder`) and encoded by LAME (`@breezystack/lamejs`),
//   both pure WebAssembly or JavaScript, so nothing native loads.

import type { FixtureFormat, GreetingErrorCode, GreetingLimits, GreetingType } from '@devresponse/voice-contracts';
import type { WireGreeting } from '../protocol.ts';

export class AudioRefused extends Error {
  readonly code: GreetingErrorCode;
  constructor(code: GreetingErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Decoded audio: one Float32Array per channel, at its own rate. */
interface Pcm {
  sampleRate: number;
  channels: Float32Array[];
}

const text = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

export function audioTypeOf(bytes: Uint8Array): GreetingType | null {
  if (bytes.length >= 12 && text(bytes, 0, 4) === 'RIFF' && text(bytes, 8, 4) === 'WAVE') return 'wav';
  if (text(bytes, 0, 3) === 'ID3') return 'mp3';
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) return 'mp3';
  return null;
}

export async function convertGreeting(
  bytes: Uint8Array,
  type: GreetingType,
  target: FixtureFormat,
  limits: GreetingLimits,
): Promise<WireGreeting> {
  try {
    if (bytes.length === 0) throw new AudioRefused('empty_file', 'no bytes');
    if (audioTypeOf(bytes) !== type) throw new AudioRefused('unsupported_file_type', 'type');
    const pcm = type === 'wav' ? readWav(bytes, limits.maxDurationMs) : await readMp3(bytes, limits.maxDurationMs);
    const mono = resample(mixDown(pcm.channels), pcm.sampleRate, target.sampleRateHz);
    if (mono.length === 0) throw new AudioRefused('empty_file', 'no samples');
    const clip =
      target.contentType === 'audio/wav'
        ? encodeWav(mono, target.sampleRateHz)
        : await encodeMp3(mono, target.sampleRateHz);
    return {
      ok: true,
      audio: Buffer.from(clip.bytes.buffer, clip.bytes.byteOffset, clip.bytes.byteLength).toString('base64'),
      format: { contentType: target.contentType, sampleRateHz: target.sampleRateHz, channels: 1 },
      durationMs: Math.max(1, Math.round(clip.durationMs)),
    };
  } catch (error) {
    if (error instanceof AudioRefused) return { ok: false, code: error.code };
    throw error;
  }
}

// WAV ---------------------------------------------------------------------------------------------

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** A data chunk size that states no length: written by recorders that stream. */
const STREAMING_SIZE = 0xffffffff;

function readWav(bytes: Uint8Array, maxDurationMs: number): Pcm {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: {
    tag: number;
    channels: number;
    sampleRate: number;
    byteRate: number;
    blockAlign: number;
    bits: number;
  } | null = null;
  for (let at = 12; ; ) {
    if (at + 8 > bytes.length) throw new AudioRefused('corrupt_file', 'no data chunk');
    const id = text(bytes, at, 4);
    const size = view.getUint32(at + 4, true);
    if (id === 'fmt ') {
      if (size < 16 || at + 8 + size > bytes.length) throw new AudioRefused('corrupt_file', 'fmt chunk');
      let tag = view.getUint16(at + 8, true);
      if (tag === WAVE_FORMAT_EXTENSIBLE && size >= 40) tag = view.getUint16(at + 32, true);
      format = {
        tag,
        channels: view.getUint16(at + 10, true),
        sampleRate: view.getUint32(at + 12, true),
        byteRate: view.getUint32(at + 16, true),
        blockAlign: view.getUint16(at + 20, true),
        bits: view.getUint16(at + 22, true),
      };
    } else if (id === 'data') {
      if (format === null) throw new AudioRefused('corrupt_file', 'data before fmt');
      const f = format;
      const supported =
        (f.tag === WAVE_FORMAT_PCM && [8, 16, 24, 32].includes(f.bits)) ||
        (f.tag === WAVE_FORMAT_FLOAT && [32, 64].includes(f.bits));
      if (
        !supported ||
        f.channels === 0 ||
        f.sampleRate === 0 ||
        f.byteRate === 0 ||
        f.blockAlign !== (f.channels * f.bits) / 8
      ) {
        throw new AudioRefused('corrupt_file', 'format');
      }
      if (size !== STREAMING_SIZE && (size / f.byteRate) * 1000 > maxDurationMs) {
        throw new AudioRefused('parse_limit_exceeded', 'stated length');
      }
      const held = Math.min(size, bytes.length - at - 8);
      const frames = Math.floor(held / f.blockAlign);
      if (frames === 0) throw new AudioRefused('empty_file', 'no samples');
      if ((frames / f.sampleRate) * 1000 > maxDurationMs) throw new AudioRefused('content_too_large', 'decoded length');
      const channels = Array.from({ length: f.channels }, () => new Float32Array(frames));
      const bytesPer = f.bits / 8;
      for (let i = 0; i < frames; i += 1) {
        for (let c = 0; c < f.channels; c += 1) {
          const p = at + 8 + i * f.blockAlign + c * bytesPer;
          (channels[c] as Float32Array)[i] = sample(view, p, f.tag, f.bits);
        }
      }
      return { sampleRate: f.sampleRate, channels };
    }
    at += 8 + size + (size % 2);
  }
}

function sample(view: DataView, at: number, tag: number, bits: number): number {
  if (tag === WAVE_FORMAT_FLOAT) return bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
  switch (bits) {
    case 8:
      return (view.getUint8(at) - 128) / 128;
    case 16:
      return view.getInt16(at, true) / 32768;
    case 24: {
      const value = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getInt8(at + 2) << 16);
      return value / 8388608;
    }
    default:
      return view.getInt32(at, true) / 2147483648;
  }
}

function encodeWav(samples: Float32Array, sampleRate: number): { bytes: Uint8Array; durationMs: number } {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const ascii = (at: number, value: string): void => {
    for (let i = 0; i < value.length; i += 1) out[at + i] = value.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, WAVE_FORMAT_PCM, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  const pcm = toInt16(samples);
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(44 + i * 2, pcm[i] as number, true);
  return { bytes: out, durationMs: (samples.length / sampleRate) * 1000 };
}

// MP3 ---------------------------------------------------------------------------------------------

/** MPEG audio versions by the header's two version bits (1 is reserved). */
const MPEG: Readonly<Record<number, { rates: number[]; kbps: number[]; samples: number; factor: number }>> = {
  3: {
    rates: [44_100, 48_000, 32_000],
    kbps: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    samples: 1152,
    factor: 144,
  },
  2: {
    rates: [22_050, 24_000, 16_000],
    kbps: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    samples: 576,
    factor: 72,
  },
  0: {
    rates: [11_025, 12_000, 8_000],
    kbps: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    samples: 576,
    factor: 72,
  },
};

interface Frame {
  at: number;
  length: number;
  sampleRate: number;
  samples: number;
  channels: number;
}

/** A Layer III frame header at `at`, or null. */
function frameAt(bytes: Uint8Array, at: number): Frame | null {
  if (at + 4 > bytes.length) return null;
  const header =
    ((bytes[at] as number) << 24) |
    ((bytes[at + 1] as number) << 16) |
    ((bytes[at + 2] as number) << 8) |
    (bytes[at + 3] as number);
  if (header >>> 21 !== 0x7ff || ((header >>> 17) & 3) !== 1) return null;
  const version = MPEG[(header >>> 19) & 3];
  const sampleRate = version?.rates[(header >>> 10) & 3];
  const kbps = version?.kbps[(header >>> 12) & 15];
  if (version === undefined || sampleRate === undefined || kbps === undefined || kbps === 0) return null;
  const length = Math.floor((version.factor * kbps * 1000) / sampleRate) + ((header >>> 9) & 1);
  return { at, length, sampleRate, samples: version.samples, channels: ((header >>> 6) & 3) === 3 ? 1 : 2 };
}

function id3v2Length(bytes: Uint8Array): number {
  if (text(bytes, 0, 3) !== 'ID3') return 0;
  if (bytes.length < 10) throw new AudioRefused('corrupt_file', 'ID3 tag');
  let size = 0;
  for (const byte of bytes.subarray(6, 10)) {
    if (byte & 0x80) throw new AudioRefused('corrupt_file', 'ID3 size');
    size = size * 0x80 + byte;
  }
  const length = 10 + size + (((bytes[5] ?? 0) & 0x10) === 0 ? 0 : 10);
  if (length > bytes.length) throw new AudioRefused('corrupt_file', 'ID3 tag past the end');
  return length;
}

/** The frames, each whole; an ID3v1 or APE tag may follow them. Throws for anything else. */
function framesOf(bytes: Uint8Array): Frame[] {
  const frames: Frame[] = [];
  let at = id3v2Length(bytes);
  while (at < bytes.length) {
    const rest = bytes.length - at;
    if ((rest === 128 && text(bytes, at, 3) === 'TAG') || text(bytes, at, 8) === 'APETAGEX') break;
    const frame = frameAt(bytes, at);
    if (frame === null || at + frame.length > bytes.length) throw new AudioRefused('corrupt_file', 'frame');
    if (frames.length > 0 && frame.sampleRate !== (frames[0] as Frame).sampleRate) {
      throw new AudioRefused('corrupt_file', 'sample rate changes');
    }
    frames.push(frame);
    at += frame.length;
  }
  return frames;
}

/** The frame count a Xing, Info or VBRI frame states, or null. */
function statedFrames(bytes: Uint8Array, first: Frame): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const offset of [13, 21, 36]) {
    const at = first.at + offset;
    const id = text(bytes, at, 4);
    if ((id === 'Xing' || id === 'Info') && at + 12 <= bytes.length) {
      return (view.getUint32(at + 4) & 1) === 1 ? view.getUint32(at + 8) : null;
    }
  }
  const vbri = first.at + 36;
  if (text(bytes, vbri, 4) === 'VBRI' && vbri + 18 <= bytes.length) return view.getUint32(vbri + 14);
  return null;
}

async function readMp3(bytes: Uint8Array, maxDurationMs: number): Promise<Pcm> {
  const frames = framesOf(bytes);
  const first = frames[0];
  if (first === undefined) throw new AudioRefused('empty_file', 'no frames');
  const stated = statedFrames(bytes, first);
  if (stated !== null && ((stated * first.samples) / first.sampleRate) * 1000 > maxDurationMs) {
    throw new AudioRefused('parse_limit_exceeded', 'stated length');
  }
  const { MPEGDecoder } = await import('mpg123-decoder');
  const decoder = new MPEGDecoder();
  await decoder.ready;
  try {
    const maxSamples = Math.ceil((maxDurationMs / 1000) * first.sampleRate);
    const channels: Float32Array[][] = [];
    let decoded = 0;
    let errors = 0;
    const BATCH = 64;
    for (let i = 0; i < frames.length; i += BATCH) {
      const batch = frames.slice(i, i + BATCH).map((frame) => bytes.subarray(frame.at, frame.at + frame.length));
      const out = decoder.decodeFrames(batch);
      errors += out.errors.length;
      out.channelData.forEach((data, c) => {
        channels[c] ??= [];
        (channels[c] as Float32Array[]).push(data.slice(0, out.samplesDecoded));
      });
      decoded += out.samplesDecoded;
      if (decoded > maxSamples) throw new AudioRefused('content_too_large', 'decoded length');
    }
    if (decoded === 0) throw new AudioRefused(errors > 0 ? 'corrupt_file' : 'empty_file', 'nothing decoded');
    return { sampleRate: first.sampleRate, channels: channels.map(join) };
  } finally {
    decoder.free();
  }
}

/** LAME's bitrate for a mono clip at the rate: one at which it keeps that rate rather than resampling. */
function kbpsFor(sampleRate: number): number {
  if (sampleRate <= 16_000) return 32;
  if (sampleRate <= 24_000) return 48;
  return 64;
}

async function encodeMp3(
  samples: Float32Array,
  sampleRate: number,
): Promise<{ bytes: Uint8Array; durationMs: number }> {
  const { Mp3Encoder } = await import('@breezystack/lamejs');
  const encoder = new Mp3Encoder(1, sampleRate, kbpsFor(sampleRate));
  const pcm = toInt16(samples);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < pcm.length; i += 1152) parts.push(encoder.encodeBuffer(pcm.subarray(i, i + 1152)));
  parts.push(encoder.flush());
  const bytes = concatBytes(parts);
  const frames = framesOf(bytes);
  const first = frames[0];
  if (first === undefined || first.sampleRate !== sampleRate || first.channels !== 1) {
    throw new Error(`the MP3 encoder wrote ${first?.sampleRate ?? 'no'} Hz, not ${sampleRate} Hz`);
  }
  const total = frames.reduce((n, frame) => n + frame.samples, 0);
  return { bytes, durationMs: (total / sampleRate) * 1000 };
}

// Samples -----------------------------------------------------------------------------------------

function mixDown(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0] as Float32Array;
  const length = Math.min(...channels.map((c) => c.length));
  const out = new Float32Array(length);
  for (const channel of channels)
    for (let i = 0; i < length; i += 1) out[i] = (out[i] as number) + (channel[i] as number) / channels.length;
  return out;
}

/** Band-limited resampling: a windowed sinc (Lanczos, 8 lobes), low-passed at the lower Nyquist rate. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const ratio = to / from;
  const length = Math.floor(input.length * ratio);
  const out = new Float32Array(length);
  const cutoff = Math.min(1, ratio);
  const lobes = 8;
  const radius = Math.ceil(lobes / cutoff);
  for (let i = 0; i < length; i += 1) {
    const center = i / ratio;
    const start = Math.floor(center) - radius + 1;
    let sum = 0;
    let weights = 0;
    for (let j = start; j < start + 2 * radius; j += 1) {
      if (j < 0 || j >= input.length) continue;
      const x = (center - j) * cutoff;
      const w = sinc(x) * sinc(x / lobes) * (Math.abs(x) < lobes ? 1 : 0);
      sum += (input[j] as number) * w;
      weights += w;
    }
    out[i] = weights === 0 ? 0 : sum / weights;
  }
  return out;
}

function sinc(x: number): number {
  if (x === 0) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}

function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] as number));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

function join(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
