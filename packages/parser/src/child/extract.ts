// One job, as a child runs it: the file checks first, then the type's reader, then the caps.
// Outcomes are values (ChildAnswer). The codes (contracts Q95): `empty_file` for zero bytes;
// `corrupt_file` for a NUL byte or invalid UTF-8 in TXT or MD, and for bytes that aren't the PDF or
// DOCX they claim; `unsupported_file_type` for bytes of another type; `encrypted_file`;
// `parse_limit_exceeded` past `maxPages`, a preflight limit or, in `ocr`, a page image over
// `maxImagePixels`; `content_too_large` past `maxChars` (UTF-16 code units of the normalized text);
// `no_extractable_text` when only whitespace or format characters remain.

import type { DocErrorCode, ExtractedPage } from '@devresponse/voice-contracts';
import { MAX_WARNINGS } from '../limits.ts';
import type { ChildAnswer, ChildJob } from '../protocol.ts';
import { DocxRefused, readDocx } from './docx.ts';
import { hasText, normalizeText } from './normalize.ts';
import { OcrBadRequest, ocrPages } from './ocr.ts';
import { PdfRefused, readPdf } from './pdf.ts';
import { checkType } from './sniff.ts';
import { ZipRefused } from './zip.ts';

const fail = (code: DocErrorCode): ChildAnswer => ({ ok: false, code });

export async function runJob(job: Exclude<ChildJob, { kind: 'greeting' }>, file: Uint8Array): Promise<ChildAnswer> {
  if (file.length === 0) return fail('empty_file');
  try {
    if (job.kind === 'ocr') {
      const refused = checkType(file, 'pdf');
      if (refused !== null) return fail(refused);
      const result = await ocrPages(file, job.pages, job.langs, job.limits);
      return finish(result.pages, result.warnings, job.limits.maxChars, true);
    }
    const refused = checkType(file, job.type);
    if (refused !== null) return fail(refused);
    switch (job.type) {
      case 'txt':
      case 'md':
        return readText(file, job.limits.maxChars);
      case 'pdf': {
        const { pages, warnings } = await readPdf(file, job.limits);
        const out: ExtractedPage[] = pages.map((page) => ({
          n: page.n,
          text: page.text,
          source: 'text',
          ...(page.needsOcr ? { needsOcr: true } : {}),
        }));
        return finish(out, warnings, job.limits.maxChars, false);
      }
      case 'docx': {
        const docx = await readDocx(file);
        const text = normalizeText([...docx.headers, docx.body, ...docx.footers].join('\n\n')).trim();
        return finish([{ n: 1, text, source: 'text' }], [], job.limits.maxChars, false);
      }
    }
  } catch (error) {
    if (error instanceof PdfRefused || error instanceof DocxRefused || error instanceof ZipRefused) {
      return fail(error.code);
    }
    if (error instanceof OcrBadRequest) return { ok: false, badRequest: error.message };
    throw error;
  }
}

function readText(file: Uint8Array, maxChars: number): ChildAnswer {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(file);
  } catch {
    return fail('corrupt_file');
  }
  if (text.includes('\u0000')) return fail('corrupt_file');
  return finish([{ n: 1, text: normalizeText(text), source: 'text' }], [], maxChars, false);
}

/**
 * The caps every answer passes: `content_too_large` past `maxChars`; `no_extractable_text` when no
 * page has text and none waits for OCR (an OCR page that read nothing is a warning instead, contracts
 * Q97); at most MAX_WARNINGS warnings of at most 500 characters.
 */
function finish(pages: ExtractedPage[], warnings: string[], maxChars: number, ocr: boolean): ChildAnswer {
  const total = pages.reduce((n, page) => n + page.text.length, 0);
  if (total > maxChars) return fail('content_too_large');
  if (!ocr && !pages.some((page) => hasText(page.text) || page.needsOcr === true)) return fail('no_extractable_text');
  return { ok: true, pages, warnings: capWarnings(warnings) };
}

export function capWarnings(warnings: readonly string[]): string[] {
  const short = warnings.map((warning) => (warning.length > 500 ? `${warning.slice(0, 497)}...` : warning));
  if (short.length <= MAX_WARNINGS) return short;
  return [...short.slice(0, MAX_WARNINGS - 1), `${short.length - (MAX_WARNINGS - 1)} more pages with warnings`];
}
