// The first-bytes check of /complete (design 10.9 step 4; 7.7 "File checks": "the bytes decide the
// type; the declared type only has to agree"). A type check only: it reads the signature at byte 0,
// never parses a document or decodes audio. Opening the file is the parser's alone (AGENTS.md,
// "Untrusted files"), which checks DOCX parts, polyglots and ZIP bombs before it reads anything.

import type { UploadFileType } from '@devresponse/voice-contracts';

/** How many first bytes /complete reads: enough for every signature and a sample of a text file. */
export const SNIFF_BYTES = 4_096;

/** What the first bytes show. `text` is UTF-8 text, which may be TXT or MD (QUESTIONS.md Q6). */
export type SniffedType = 'pdf' | 'zip' | 'ole' | 'wav' | 'mp3' | 'text' | 'unknown';

const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  if (bytes.length < at + signature.length) return false;
  return signature.every((byte, i) => bytes[at + i] === byte);
}

const PDF = ascii('%PDF-');
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const RIFF = ascii('RIFF');
const WAVE = ascii('WAVE');
const ID3 = ascii('ID3');
const UTF8_BOM = [0xef, 0xbb, 0xbf];

/**
 * An MPEG audio frame header at byte 0 (an MP3 without ID3 tags): 11 sync bits, a version other than
 * the reserved one, layer III, a bitrate index other than "bad", and a sampling rate other than the
 * reserved one.
 */
function mp3Frame(bytes: Uint8Array): boolean {
  const [b0, b1, b2] = bytes;
  if (b0 === undefined || b1 === undefined || b2 === undefined) return false;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0b11;
  const layer = (b1 >> 1) & 0b11;
  const bitrate = (b2 >> 4) & 0b1111;
  const sampling = (b2 >> 2) & 0b11;
  return version !== 0b01 && layer === 0b01 && bitrate !== 0b1111 && sampling !== 0b11;
}

/**
 * Whether the bytes are UTF-8 text: valid UTF-8 (a BOM allowed), no NUL and no control characters but
 * tab, line feed, form feed and carriage return. `truncated` says the bytes are only the start of the
 * file, so a character cut at the end is allowed. UTF-16 and other encodings are refused (Q6).
 */
function utf8Text(bytes: Uint8Array, truncated: boolean): boolean {
  let i = startsWith(bytes, UTF8_BOM) ? 3 : 0;
  while (i < bytes.length) {
    const byte = bytes[i] as number;
    if (byte < 0x80) {
      if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) return false;
      if (byte === 0x7f) return false;
      i += 1;
      continue;
    }
    let length: number;
    let min: number;
    if (byte >= 0xc2 && byte <= 0xdf) {
      length = 2;
      min = 0x80;
    } else if (byte >= 0xe0 && byte <= 0xef) {
      length = 3;
      min = 0x800;
    } else if (byte >= 0xf0 && byte <= 0xf4) {
      length = 4;
      min = 0x10000;
    } else {
      return false;
    }
    if (i + length > bytes.length) {
      // A character cut where the read stopped: only the continuation bytes present are checked.
      if (!truncated) return false;
      for (let j = i + 1; j < bytes.length; j += 1) if (((bytes[j] as number) & 0xc0) !== 0x80) return false;
      return true;
    }
    let point = byte & (0xff >> (length + 1));
    for (let j = 1; j < length; j += 1) {
      const next = bytes[i + j] as number;
      if ((next & 0xc0) !== 0x80) return false;
      point = (point << 6) | (next & 0x3f);
    }
    if (point < min || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return false;
    i += length;
  }
  return true;
}

/**
 * What the first bytes of a file show. `truncated`: the bytes are the first SNIFF_BYTES of a longer
 * file. Signatures are read at byte 0 only, so a file with anything before its signature is
 * `unknown`, never matched further in (7.7 "Polyglots" is the parser's).
 */
export function sniff(bytes: Uint8Array, truncated: boolean): SniffedType {
  if (startsWith(bytes, PDF)) return 'pdf';
  if (startsWith(bytes, ZIP)) return 'zip';
  if (startsWith(bytes, OLE)) return 'ole';
  if (startsWith(bytes, RIFF) && startsWith(bytes, WAVE, 8)) return 'wav';
  if (startsWith(bytes, ID3) || mp3Frame(bytes)) return 'mp3';
  if (bytes.length > 0 && utf8Text(bytes, truncated)) return 'text';
  return 'unknown';
}

/**
 * Whether the bytes show the declared type: a PDF signature for `pdf`, a ZIP from byte 0 for `docx`
 * (the parser then checks it is a Word document without macros, 7.7), RIFF/WAVE for `wav`, an ID3 tag
 * or an MPEG layer III frame for `mp3`, and UTF-8 text for `txt` and `md`. OLE files are never accepted
 * (legacy `.doc` and password-protected Word files, 7.7).
 */
export function bytesShow(type: UploadFileType, sniffed: SniffedType): boolean {
  switch (type) {
    case 'pdf':
      return sniffed === 'pdf';
    case 'docx':
      return sniffed === 'zip';
    case 'wav':
      return sniffed === 'wav';
    case 'mp3':
      return sniffed === 'mp3';
    case 'txt':
    case 'md':
      return sniffed === 'text';
  }
}
