// OCR of the pages `extract` flagged (7.7 "Scanned PDF pages"): pdf.js renders each page on a canvas,
// and tesseract.js reads it with the English and French data installed with this package
// (@tesseract.js-data/eng and /fra), never fetched at run time. One worker serves the whole call; a
// page that runs past `ocrPageTimeoutMs` ends that worker, comes back empty with a warning, and the
// next page gets a fresh worker. Each page records its confidence, and a low one adds a warning
// (contracts Q97).
//
// A page is rendered at OCR_RENDER_DPI, or lower so that its image stays within `maxImagePixels`; a
// page that would need fewer than OCR_MIN_DPI to fit fails the call as `parse_limit_exceeded`
// (contracts Q95; QUESTIONS.md Q3).

import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentLang, ExtractedPage, ParseLimits } from '@devresponse/voice-contracts';
import { LOW_OCR_CONFIDENCE, OCR_MIN_DPI, OCR_RENDER_DPI } from '../limits.ts';
import { normalizeText } from './normalize.ts';
import { openPdf, PdfRefused } from './pdf.ts';

/** A request the parser can only refuse once it has the file: the endpoint answers 400. */
export class OcrBadRequest extends Error {}

const TESSERACT_LANG: Readonly<Record<DocumentLang, string>> = { en: 'eng', fr: 'fra' };
/** The model folder of @tesseract.js-data: the LSTM integer model tesseract.js loads by default. */
const MODEL_FOLDER = '4.0.0_best_int';

interface Recognizer {
  recognize(image: Buffer): Promise<{ data: { text: string; confidence: number } }>;
  terminate(): Promise<unknown>;
}

export interface OcrResult {
  pages: ExtractedPage[];
  warnings: string[];
}

export async function ocrPages(
  bytes: Uint8Array,
  pages: readonly number[],
  langs: readonly DocumentLang[],
  limits: ParseLimits,
): Promise<OcrResult> {
  const doc = await openPdf(bytes, limits);
  const data = languageFolder(langs.length === 0 ? ['en', 'fr'] : langs);
  let worker: Recognizer | null = null;
  try {
    if (pages.length > limits.maxPages) throw new PdfRefused('parse_limit_exceeded', 'pages');
    const outside = pages.find((n) => n > doc.numPages);
    if (outside !== undefined) throw new OcrBadRequest(`page ${outside} is past the document's ${doc.numPages} pages`);
    const { createCanvas } = await import('@napi-rs/canvas');
    const out: ExtractedPage[] = [];
    const warnings: string[] = [];
    for (const n of pages) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const fit = Math.sqrt(limits.maxImagePixels / Math.max(1, base.width * base.height));
      const scale = Math.min(OCR_RENDER_DPI / 72, fit);
      if (scale * 72 < OCR_MIN_DPI || !Number.isFinite(scale)) {
        throw new PdfRefused('parse_limit_exceeded', `page ${n} over ${limits.maxImagePixels} pixels`);
      }
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport, canvas }).promise;
      const image = await canvas.encode('png');
      page.cleanup();

      worker ??= await startWorker(data.langs, data.path);
      const read = await withTimeout(worker.recognize(image), limits.ocrPageTimeoutMs);
      if (read === null) {
        await worker.terminate().catch(() => {});
        worker = null;
        warnings.push(`page ${n}: OCR ran past ${limits.ocrPageTimeoutMs} ms and was stopped`);
        out.push({ n, text: '', source: 'ocr', confidence: 0 });
        continue;
      }
      const confidence = Math.max(0, Math.min(100, Math.round(read.data.confidence)));
      const text = normalizeText(read.data.text).trim();
      if (text === '') warnings.push(`page ${n}: OCR found no text`);
      else if (confidence < LOW_OCR_CONFIDENCE) warnings.push(`page ${n}: low OCR confidence (${confidence})`);
      out.push({ n, text, source: 'ocr', confidence });
    }
    return { pages: out, warnings };
  } finally {
    await worker?.terminate().catch(() => {});
    await doc.destroy?.().catch(() => {});
    rmSync(data.path, { recursive: true, force: true });
  }
}

/**
 * A folder holding the languages' data files, as tesseract.js wants them side by side: links to the
 * files installed with the package, in a folder of the child's own. tesseract.js's own way of passing
 * data in memory joins the bytes into the language name (7.0.0), so it can't be used.
 */
function languageFolder(langs: readonly DocumentLang[]): { path: string; langs: string[] } {
  const require = createRequire(import.meta.url);
  const path = mkdtempSync(join(tmpdir(), 'voice-ocr-'));
  const codes = [...new Set(langs.map((lang) => TESSERACT_LANG[lang]))];
  for (const code of codes) {
    const installed = join(dirname(require.resolve(`@tesseract.js-data/${code}/package.json`)), MODEL_FOLDER);
    symlinkSync(join(installed, `${code}.traineddata.gz`), join(path, `${code}.traineddata.gz`));
  }
  return { path, langs: codes };
}

async function startWorker(langs: string[], langPath: string): Promise<Recognizer> {
  const { createWorker } = await import('tesseract.js');
  let failed: unknown = null;
  const worker = await createWorker(langs, 1, {
    langPath,
    gzip: true,
    cacheMethod: 'none',
    // Without a handler a worker's error ends the process (4.5 research); the call fails instead.
    errorHandler: (error: unknown) => {
      failed = error;
    },
  } as Parameters<typeof createWorker>[2]);
  if (failed !== null) throw failed;
  return worker as unknown as Recognizer;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}
