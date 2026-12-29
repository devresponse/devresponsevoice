// PDF (7.7 "Text extraction"): unpdf's pdf.js reads each page's text layer in reading order, one
// line per text line, so a table row stays on one line and a price beside its service.
// pdf-inspector checks every page (not a sample) and flags those without a usable text layer, which
// go back flagged `needsOcr` for the OCR queue; a page whose text layer pdf.js finds empty is flagged
// too. The page count is checked before any page is read. A locked PDF is `encrypted_file`.
//
// pdf.js runs with `isEvalSupported: false` (7.7 "Versions"), without system or embedded fonts it
// would load, and with images capped at `maxImagePixels`.

import type { DocErrorCode, ParseLimits } from '@devresponse/voice-contracts';
import { hasText, normalizeText } from './normalize.ts';

export class PdfRefused extends Error {
  readonly code: DocErrorCode;
  constructor(code: DocErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** The subset of pdf.js's document proxy the parser uses. */
export interface PdfDocument {
  numPages: number;
  getPage(n: number): Promise<PdfPageProxy>;
  destroy?(): Promise<void>;
}

export interface PdfPageProxy {
  getTextContent(): Promise<{ items: ReadonlyArray<TextItem | { type: string }> }>;
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: Record<string, unknown>): { promise: Promise<void> };
  cleanup(): void;
}

interface TextItem {
  str: string;
  hasEOL: boolean;
  transform: number[];
  width: number;
  height: number;
}

let canvasReady: Promise<void> | null = null;

/**
 * pdf.js draws images through a canvas factory that looks for @napi-rs/canvas on globalThis in its
 * serverless build; rendering for OCR and image decoding need it, on Bun and Node alike.
 */
export function loadCanvas(): Promise<void> {
  canvasReady ??= import('@napi-rs/canvas').then((canvas) => {
    (globalThis as Record<symbol, unknown>)[Symbol.for('unpdf.canvasModule')] = canvas;
  });
  return canvasReady;
}

export async function openPdf(bytes: Uint8Array, limits: ParseLimits): Promise<PdfDocument> {
  await loadCanvas();
  const { getDocumentProxy } = await import('unpdf');
  try {
    // pdf.js may take over the buffer it is given, so it gets a copy.
    return (await getDocumentProxy(bytes.slice(), {
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      maxImageSize: limits.maxImagePixels,
      stopAtErrors: false,
      verbosity: 0,
    } as Parameters<typeof getDocumentProxy>[1])) as unknown as PdfDocument;
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name;
    if (name === 'PasswordException') throw new PdfRefused('encrypted_file', 'password');
    throw new PdfRefused('corrupt_file', error instanceof Error ? error.message : 'unreadable');
  }
}

export interface PdfPageText {
  n: number;
  text: string;
  needsOcr: boolean;
}

export interface PdfText {
  pages: PdfPageText[];
  warnings: string[];
}

export async function readPdf(bytes: Uint8Array, limits: ParseLimits): Promise<PdfText> {
  const doc = await openPdf(bytes, limits);
  try {
    if (doc.numPages > limits.maxPages) throw new PdfRefused('parse_limit_exceeded', `${doc.numPages} pages`);
    if (doc.numPages === 0) throw new PdfRefused('corrupt_file', 'no pages');
    const flagged = await inspect(bytes);
    const warnings: string[] = [];
    const pages: PdfPageText[] = [];
    for (let n = 1; n <= doc.numPages; n += 1) {
      let text = '';
      try {
        const page = await doc.getPage(n);
        text = normalizeText(lines((await page.getTextContent()).items));
        page.cleanup();
      } catch {
        warnings.push(`page ${n}: the text layer can't be read`);
      }
      pages.push({ n, text, needsOcr: flagged.has(n) || !hasText(text) });
    }
    return { pages, warnings };
  } finally {
    await doc.destroy?.().catch(() => {});
  }
}

/** The 1-based pages pdf-inspector finds without a usable text layer, every page checked. */
async function inspect(bytes: Uint8Array): Promise<Set<number>> {
  try {
    const { extractPagesMarkdown } = await import('@firecrawl/pdf-inspector');
    const result = extractPagesMarkdown(Buffer.from(bytes));
    return new Set(result.pages.filter((page) => page.needsOcr).map((page) => page.page + 1));
  } catch {
    // pdf.js read the file; a page whose text layer it finds empty is still flagged.
    return new Set();
  }
}

/**
 * Text items in content order, one line per text line: a line break where pdf.js marks one or where
 * the baseline moves, a space where items on one line are apart.
 */
function lines(items: ReadonlyArray<TextItem | { type: string }>): string {
  let out = '';
  let last: { y: number; endX: number; height: number } | null = null;
  for (const item of items) {
    if (!('str' in item)) continue;
    const x = item.transform[4] ?? 0;
    const y = item.transform[5] ?? 0;
    if (last !== null) {
      const tolerance = Math.max(1, Math.min(last.height, item.height || last.height) * 0.5);
      if (Math.abs(y - last.y) > tolerance) out += '\n';
      else if (
        x - last.endX > Math.max(0.5, (item.height || last.height) * 0.15) &&
        !/\s$/.test(out) &&
        item.str !== ''
      ) {
        out += ' ';
      }
    }
    out += item.str;
    if (item.hasEOL) {
      out += '\n';
      last = null;
    } else {
      last = { y, endX: x + item.width, height: item.height > 0 ? item.height : 10 };
    }
  }
  return out;
}
