// Greeting files at test time (W1-PARSE brief, "The corpora"): a WAV written here, an MP3 encoded by
// LAME, and the broken and lying shapes greetingConverterContract needs. A tone stands in for a voice.

import { Mp3Encoder } from '@breezystack/lamejs';
import type { GreetingSamples } from '@devresponse/voice-contracts/suites';

const ascii = (text: string): number[] => Array.from(text, (char) => char.charCodeAt(0));

/** A 16-bit mono tone of `ms` at `rate`. */
export function tone(ms: number, rate: number): Int16Array {
  const n = Math.round((ms / 1000) * rate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate));
  return out;
}

/** A canonical 44-byte header PCM WAV; `statedBytes` overrides the data chunk's size. */
export function wavOf(samples: Int16Array, rate: number, statedBytes?: number): Uint8Array {
  const data = samples.length * 2;
  const out = new Uint8Array(44 + data);
  const view = new DataView(out.buffer);
  out.set(ascii('RIFF'), 0);
  view.setUint32(4, 36 + data, true);
  out.set(ascii('WAVEfmt '), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set(ascii('data'), 36);
  view.setUint32(40, statedBytes ?? data, true);
  for (let i = 0; i < samples.length; i += 1) view.setInt16(44 + i * 2, samples[i] as number, true);
  return out;
}

/** An MP3 by LAME, with no Xing, Info or ID3 length: only decoding finds how long it runs. */
export function mp3Of(samples: Int16Array, rate: number, kbps = 64): Uint8Array {
  const encoder = new Mp3Encoder(1, rate, kbps);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < samples.length; i += 1152) parts.push(encoder.encodeBuffer(samples.subarray(i, i + 1152)));
  parts.push(encoder.flush());
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** An MP3's length by its frames (MPEG-1 Layer III here: 1152 samples a frame). */
export function mp3FramesMs(mp3: Uint8Array, rate: number): number {
  let frames = 0;
  for (let at = 0; at + 4 <= mp3.length; ) {
    if (mp3[at] !== 0xff || ((mp3[at + 1] as number) & 0xe0) !== 0xe0) break;
    const kbps =
      [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][((mp3[at + 2] as number) >> 4) & 15] ?? 0;
    const padding = ((mp3[at + 2] as number) >> 1) & 1;
    at += Math.floor((144 * kbps * 1000) / rate) + padding;
    frames += 1;
  }
  return (frames * 1152 * 1000) / rate;
}

export function samples(): GreetingSamples {
  const wavRate = 22_050;
  const wav = wavOf(tone(2_000, wavRate), wavRate);
  const mp3Rate = 44_100;
  const mp3 = mp3Of(tone(2_000, mp3Rate), mp3Rate);
  const mp3Ms = mp3FramesMs(mp3, mp3Rate);
  return {
    wav: { bytes: wav, type: 'wav', durationMs: 2_000 },
    mp3: { bytes: mp3, type: 'mp3', durationMs: mp3Ms },
    // A `fmt ` chunk cut short: the file ends inside it.
    corruptWav: Uint8Array.from([...ascii('RIFF'), 36, 0, 0, 0, ...ascii('WAVEfmt '), 16, 0, 0, 0, 1, 0, 1, 0]),
    // A frame header whose sample rate index is the reserved 3, then filler.
    corruptMp3: Uint8Array.from([0xff, 0xfb, 0x9c, 0x44, ...new Array<number>(400).fill(0)]),
    // One second of audio whose data chunk states ten.
    overstated: {
      bytes: wavOf(tone(1_000, wavRate), wavRate, 10 * wavRate * 2),
      type: 'wav',
      durationMs: 1_000,
      statedMs: 10_000,
    },
    understated: { bytes: mp3, type: 'mp3', durationMs: mp3Ms, statedMs: null },
  };
}
