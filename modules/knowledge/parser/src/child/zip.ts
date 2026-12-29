// The DOCX preflight (7.7 "ZIP bombs"): before mammoth sees a DOCX, yauzl reads only the archive's
// directory, with entry sizes validated: at most DOCX_PREFLIGHT_LIMITS.MAX_ENTRIES entries and
// MAX_UNCOMPRESSED_BYTES in total, a capped compression ratio for large entries, and no overlapping
// entries. Nothing is ever extracted to disk: parts are inflated in memory, each to at most the size
// its directory entry states, once the directory passed. Plus the small writer that puts a DOCX back
// together after hidden text is dropped (docx.ts).

import { inflateRawSync } from 'node:zlib';
import { DOCX_PREFLIGHT_LIMITS } from '@devresponse/voice-contracts';
import yauzl from 'yauzl';
import { LARGE_ZIP_ENTRY_BYTES } from '../limits.ts';

export interface ZipEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Where the entry's compressed bytes start: after its local header. */
  dataStart: number;
}

/** A preflight refusal: the code is the one the extraction fails with. */
export class ZipRefused extends Error {
  readonly code: 'parse_limit_exceeded' | 'corrupt_file' | 'encrypted_file';
  constructor(code: ZipRefused['code'], message: string) {
    super(message);
    this.code = code;
  }
}

interface YauzlEntry {
  fileName: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  relativeOffsetOfLocalHeader: number;
  generalPurposeBitFlag: number;
  isEncrypted(): boolean;
}

interface YauzlZipFile {
  entryCount: number;
  readEntry(): void;
  on(event: 'entry', listener: (entry: YauzlEntry) => void): void;
  on(event: 'end', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  readLocalFileHeader(
    entry: YauzlEntry,
    options: { minimal: true },
    callback: (error: Error | null, header: { fileDataStart: number }) => void,
  ): void;
}

type FromBuffer = (
  buffer: Buffer,
  options: Record<string, boolean>,
  callback: (error: Error | null, zip: YauzlZipFile) => void,
) => void;

/** Reads and checks the archive's directory, and nothing else. Throws ZipRefused. */
export async function preflight(bytes: Uint8Array): Promise<ZipEntry[]> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const zip = await new Promise<YauzlZipFile>((resolve, reject) => {
    (yauzl.fromBuffer as unknown as FromBuffer)(
      buffer,
      { lazyEntries: true, decodeStrings: true, validateEntrySizes: true, strictFileNames: true },
      (error, opened) => (error ? reject(new ZipRefused('corrupt_file', error.message)) : resolve(opened)),
    );
  });
  if (zip.entryCount > DOCX_PREFLIGHT_LIMITS.MAX_ENTRIES) {
    throw new ZipRefused('parse_limit_exceeded', `${zip.entryCount} entries`);
  }
  const raw = await new Promise<YauzlEntry[]>((resolve, reject) => {
    const found: YauzlEntry[] = [];
    zip.on('entry', (entry) => {
      found.push(entry);
      if (found.length > DOCX_PREFLIGHT_LIMITS.MAX_ENTRIES) reject(new ZipRefused('parse_limit_exceeded', 'entries'));
      else zip.readEntry();
    });
    zip.on('end', () => resolve(found));
    zip.on('error', (error) =>
      reject(error instanceof ZipRefused ? error : new ZipRefused('corrupt_file', error.message)),
    );
    zip.readEntry();
  });

  let total = 0;
  const names = new Set<string>();
  const entries: ZipEntry[] = [];
  for (const entry of raw) {
    if (entry.isEncrypted()) throw new ZipRefused('encrypted_file', 'encrypted entry');
    if (names.has(entry.fileName)) throw new ZipRefused('corrupt_file', 'duplicate entry name');
    names.add(entry.fileName);
    total += entry.uncompressedSize;
    if (total > DOCX_PREFLIGHT_LIMITS.MAX_UNCOMPRESSED_BYTES) {
      throw new ZipRefused('parse_limit_exceeded', 'uncompressed total');
    }
    if (
      entry.uncompressedSize >= LARGE_ZIP_ENTRY_BYTES &&
      entry.uncompressedSize > entry.compressedSize * DOCX_PREFLIGHT_LIMITS.COMPRESSION_RATIO_LIMIT_MIN
    ) {
      throw new ZipRefused('parse_limit_exceeded', 'compression ratio');
    }
    const header = await new Promise<{ fileDataStart: number }>((resolve, reject) => {
      zip.readLocalFileHeader(entry, { minimal: true }, (error, read) =>
        error ? reject(new ZipRefused('corrupt_file', error.message)) : resolve(read),
      );
    });
    entries.push({
      name: entry.fileName,
      method: entry.compressionMethod,
      crc32: entry.crc32,
      compressedSize: entry.compressedSize,
      uncompressedSize: entry.uncompressedSize,
      dataStart: header.fileDataStart,
    });
    // The local header may only be where the directory says, and its data must lie in the file.
    if (header.fileDataStart + entry.compressedSize > bytes.length) {
      throw new ZipRefused('corrupt_file', 'entry past the end');
    }
    if (entry.relativeOffsetOfLocalHeader >= header.fileDataStart) throw new ZipRefused('corrupt_file', 'local header');
  }
  checkOverlaps(raw, entries);
  return entries;
}

/** No two entries share bytes, from each local header to the end of its data (overlapping-entry bombs). */
function checkOverlaps(raw: readonly YauzlEntry[], entries: readonly ZipEntry[]): void {
  const spans = raw
    .map((entry, i) => ({
      start: entry.relativeOffsetOfLocalHeader,
      end: (entries[i] as ZipEntry).dataStart + entry.compressedSize,
    }))
    .sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i += 1) {
    if ((spans[i] as { start: number }).start < (spans[i - 1] as { end: number }).end) {
      throw new ZipRefused('parse_limit_exceeded', 'overlapping entries');
    }
  }
}

/** One entry's bytes, inflated in memory to at most the size its directory entry states. */
export function readEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  const data = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) throw new ZipRefused('corrupt_file', 'stored size');
    return data;
  }
  if (entry.method !== 8) throw new ZipRefused('corrupt_file', `compression method ${entry.method}`);
  let out: Buffer;
  try {
    out = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  } catch {
    throw new ZipRefused('corrupt_file', 'inflate');
  }
  if (out.length !== entry.uncompressedSize) throw new ZipRefused('corrupt_file', 'inflated size');
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

// Writing ---------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** An entry to write: stored bytes, or an entry copied as it was, still compressed. */
export type ZipPart = { name: string; data: Uint8Array } | { name: string; copy: ZipEntry; from: Uint8Array };

/** Writes a ZIP of the parts, in order: new parts stored, copied parts as they were. */
export function writeZip(parts: readonly ZipPart[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = new TextEncoder().encode(part.name);
    const stored = 'data' in part;
    const data = stored
      ? part.data
      : part.from.subarray(part.copy.dataStart, part.copy.dataStart + part.copy.compressedSize);
    const method = stored ? 0 : part.copy.method;
    const crc = stored ? crc32(part.data) : part.copy.crc32;
    const size = stored ? part.data.length : part.copy.uncompressedSize;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint16(8, method, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, method, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    chunks.push(new Uint8Array(local.buffer), name, data);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, parts.length, true);
  end.setUint16(10, parts.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of all) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
