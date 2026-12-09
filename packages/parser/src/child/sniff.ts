// File checks (7.7 "File checks"): the bytes decide the type, and the declared type only has to
// agree. Polyglots are refused: a PDF carrying a ZIP or OLE structure after its last %%EOF, an OLE
// header anywhere in a PDF, a ZIP that doesn't start at byte 0 or doesn't end at the file's end, and
// a ZIP whose first kilobyte holds a PDF header, which PDF readers accept (pdf.js looks there).

import type { DocErrorCode, ExtractableType } from '@devresponse/voice-contracts';

export type Sniffed = 'pdf' | 'zip' | 'ole' | 'unknown';

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_LOCAL = [0x50, 0x4b, 0x03, 0x04];
const ZIP_END = [0x50, 0x4b, 0x05, 0x06];
const PDF_MAGIC = ascii('%PDF-');
const EOF_MARK = ascii('%%EOF');
/** The bytes pdf.js searches for a PDF header. */
const PDF_HEADER_WINDOW = 1024;

export function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
}

export function startsWith(bytes: Uint8Array, magic: readonly number[], at = 0): boolean {
  if (at + magic.length > bytes.length) return false;
  for (let i = 0; i < magic.length; i += 1) if (bytes[at + i] !== magic[i]) return false;
  return true;
}

export function indexOf(bytes: Uint8Array, magic: readonly number[], from = 0, to = bytes.length): number {
  const first = magic[0];
  const end = Math.min(to, bytes.length) - magic.length;
  for (let i = bytes.indexOf(first as number, from); i !== -1 && i <= end; i = bytes.indexOf(first as number, i + 1)) {
    if (startsWith(bytes, magic, i)) return i;
  }
  return -1;
}

function lastIndexOf(bytes: Uint8Array, magic: readonly number[]): number {
  for (
    let i = bytes.lastIndexOf(magic[0] as number);
    i !== -1;
    i = i === 0 ? -1 : bytes.lastIndexOf(magic[0] as number, i - 1)
  ) {
    if (startsWith(bytes, magic, i)) return i;
  }
  return -1;
}

/** The type the first bytes show. */
export function sniff(bytes: Uint8Array): Sniffed {
  if (startsWith(bytes, PDF_MAGIC)) return 'pdf';
  if (startsWith(bytes, ZIP_LOCAL) || startsWith(bytes, ZIP_END)) return 'zip';
  if (startsWith(bytes, OLE_MAGIC)) return 'ole';
  return 'unknown';
}

/** An OLE file that is an encrypted Office document: its directory names the EncryptedPackage stream. */
function isEncryptedOffice(bytes: Uint8Array): boolean {
  const name = Array.from('EncryptedPackage').flatMap((char) => [char.charCodeAt(0), 0]);
  return indexOf(bytes, name) !== -1;
}

/**
 * The check every file passes before its reader sees it: null when the bytes agree with the
 * declared type, otherwise the failure. An empty file has been refused already.
 */
export function checkType(bytes: Uint8Array, declared: ExtractableType): DocErrorCode | null {
  const found = sniff(bytes);
  if (declared === 'txt' || declared === 'md') {
    // Text is checked as strict UTF-8 by its reader; a file that starts as a container is that container.
    return found === 'unknown' ? null : 'unsupported_file_type';
  }
  if (found === 'ole') {
    // Legacy .doc files and password-protected Word files are OLE (7.7 "File checks").
    return declared === 'docx' && isEncryptedOffice(bytes) ? 'encrypted_file' : 'unsupported_file_type';
  }
  if (found === 'unknown') return 'corrupt_file';
  if (found !== (declared === 'pdf' ? 'pdf' : 'zip')) return 'unsupported_file_type';
  return declared === 'pdf' ? checkPdfPolyglot(bytes) : checkZipPolyglot(bytes);
}

function checkPdfPolyglot(bytes: Uint8Array): DocErrorCode | null {
  if (indexOf(bytes, OLE_MAGIC) !== -1) return 'unsupported_file_type';
  const eof = lastIndexOf(bytes, EOF_MARK);
  if (eof === -1) return null; // pdf.js reads a PDF without one; whether it parses is the reader's call.
  const tail = bytes.subarray(eof + EOF_MARK.length);
  for (const magic of [ZIP_LOCAL, ZIP_END, OLE_MAGIC, PDF_MAGIC]) {
    if (indexOf(tail, magic) !== -1) return 'unsupported_file_type';
  }
  return null;
}

function checkZipPolyglot(bytes: Uint8Array): DocErrorCode | null {
  if (!startsWith(bytes, ZIP_LOCAL)) return 'corrupt_file';
  if (indexOf(bytes, PDF_MAGIC, 0, PDF_HEADER_WINDOW) !== -1) return 'unsupported_file_type';
  // The end-of-central-directory record must end exactly at the file's end: nothing appended.
  const end = lastIndexOf(bytes, ZIP_END);
  if (end === -1 || end + 22 > bytes.length) return 'corrupt_file';
  const commentLength = (bytes[end + 20] as number) | ((bytes[end + 21] as number) << 8);
  if (end + 22 + commentLength !== bytes.length) return 'unsupported_file_type';
  return null;
}
