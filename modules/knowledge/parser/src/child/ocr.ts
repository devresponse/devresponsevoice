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
import { type LayoutItem, layoutLines } from './layout.ts';
import { normalizeText } from './normalize.ts';
import { openPdf, PdfRefused } from './pdf.ts';

/** A request the parser can only refuse once it has the file: the endpoint answers 400. */
export class OcrBadRequest extends Error {}

const TESSERACT_LANG: Readonly<Record<DocumentLang, string>> = { en: 'eng', fr: 'fra' };
/** The model folder of @tesseract.js-data: the LSTM integer model tesseract.js loads by default. */
const MODEL_FOLDER = '4.0.0_best_int';

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The parts of tesseract.js's answer read here. */
interface OcrBlocks {
  confidence: number;
  blocks: Array<{
    paragraphs: Array<{ lines: Array<{ words: Array<{ text: string; bbox: Box }>; baseline: Box }> }>;
  }> | null;
}

interface Recognizer {
  recognize(
    image: Buffer,
    options: Record<string, never>,
    output: { text: boolean; blocks: boolean },
  ): Promise<{ data: OcrBlocks }>;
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
      const read = await withTimeout(
        worker.recognize(image, {}, { text: false, blocks: true }),
        limits.ocrPageTimeoutMs,
      );
      if (read === null) {
        await worker.terminate().catch(() => {});
        worker = null;
        warnings.push(`page ${n}: OCR ran past ${limits.ocrPageTimeoutMs} ms and was stopped`);
        out.push({ n, text: '', source: 'ocr', confidence: 0 });
        continue;
      }
      const confidence = Math.max(0, Math.min(100, Math.round(read.data.confidence)));
      const text = normalizeText(layoutLines(ocrLines(read.data, canvas.height, scale))).trim();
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
 * The words OCR found, line by line, in PDF units (`scale` pixels each). A word's bottom is its line's
 * baseline, unless the word sits above it, as a raised footnote mark does.
 */
function ocrLines(page: OcrBlocks, imageHeight: number, scale: number): LayoutItem[][] {
  const lines = (page.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) => paragraph.lines));
  return lines.map((line) =>
    line.words.map((word) => {
      const { x0, y0, x1, y1 } = word.bbox;
      const { baseline } = line;
      const run = baseline.x1 - baseline.x0;
      const slope = run === 0 ? 0 : (baseline.y1 - baseline.y0) / run;
      const base = baseline.y0 + slope * ((x0 + x1) / 2 - baseline.x0);
      return {
        str: word.text,
        x: x0 / scale,
        y: (imageHeight - Math.min(y1, base)) / scale,
        width: (x1 - x0) / scale,
        height: (y1 - y0) / scale,
      };
    }),
  );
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
