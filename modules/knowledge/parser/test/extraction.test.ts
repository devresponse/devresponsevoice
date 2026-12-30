// The extraction corpus (16 "Extraction quality"; 7.7 "Text extraction"): English and French price
// lists, hours and an address, as a born-digital PDF, a scanned page, a DOCX with a table, a header
// and a footer, TXT and MD. Checks what W1-KNOW's chunker will read: a table row on one line with its
// price, accents intact, OCR text with a confidence, header and footer text, and hidden text gone.
// Real Québec scans join the labelled question set (7.6), not this repository.

import type { ParseLimits } from '@devresponse/voice-contracts';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { LocalDocumentExtractor } from '../src/client.ts';
import { DOCX_TEXT, docx, SCANNED_TEXT, scannedPdf, textPdf } from './fixtures/corpus.ts';
import { type Harness, startHarness } from './harness.ts';

const LIMITS: ParseLimits = {
  timeoutMs: 30_000,
  ocrPageTimeoutMs: 20_000,
  memoryMb: 512,
  maxPages: 100,
  maxChars: 1_000_000,
  maxImagePixels: 16_000_000,
};
const utf8 = new TextEncoder();

let harness: Harness;
let extractor: LocalDocumentExtractor;
beforeAll(async () => {
  harness = await startHarness();
  extractor = new LocalDocumentExtractor({ url: harness.url, fetch: harness.fetch });
});
afterAll(() => harness.close());

async function textOf(bytes: Uint8Array, type: 'pdf' | 'docx' | 'txt' | 'md'): Promise<string[]> {
  const result = await extractor.extract({ bytes, type, langs: ['en', 'fr'] }, LIMITS);
  if (!result.ok) throw new Error(`expected text, got ${result.code}`);
  return result.pages.map((page) => page.text);
}

describe('extraction corpus (16 "Extraction quality")', () => {
  it('reads a born-digital PDF page by page, a table row per line, French accents intact', async () => {
    const [first, second] = await textOf(textPdf(), 'pdf');
    expect(first?.split('\n')).toContain('Whitening | 350 dollars');
    expect(second?.split('\n')).toContain('Chauffe-eau (installation) | 1 299,00 $');
    expect(second).toContain('Nettoyage dentaire : 120 $ par visite, ouvert le samedi');
  });

  it('flags only the scanned page, and OCR reads it in English and French with a confidence', async () => {
    const bytes = scannedPdf();
    const extracted = await extractor.extract({ bytes, type: 'pdf', langs: ['en', 'fr'] }, LIMITS);
    if (!extracted.ok) throw new Error(extracted.code);
    expect(extracted.pages.map((page) => page.needsOcr === true)).toEqual([false, true]);
    const read = await extractor.ocr({ bytes, pages: [2], langs: ['en', 'fr'] }, LIMITS);
    if (!read.ok) throw new Error(read.code);
    const [page] = read.pages;
    expect(page?.source).toBe('ocr');
    expect(page?.text).toContain(SCANNED_TEXT);
    expect(page?.text).toContain('42 Rue Principale');
    expect(page?.confidence ?? 0).toBeGreaterThan(60);
  });

  it('refuses an OCR page past the end of the document, as invalid_request', async () => {
    await expect(extractor.ocr({ bytes: scannedPdf(), pages: [3], langs: ['en'] }, LIMITS)).rejects.toMatchObject({
      name: 'VendorError',
      kind: 'invalid_request',
    });
  });

  it('reads a DOCX: body, table rows, header and footer; hidden text by property or style is gone', async () => {
    const [text = ''] = await textOf(docx(), 'docx');
    expect(text).toContain(DOCX_TEXT.text);
    expect(text).toContain('Nous parlons français.');
    expect(text).toContain('| Filling | 180 dollars |');
    expect(text).toContain('| Plombage | 180 $ |');
    expect(text).toContain(DOCX_TEXT.headerText);
    expect(text).toContain(DOCX_TEXT.footerText);
    expect(text).not.toContain(DOCX_TEXT.hiddenText);
    expect(text).not.toContain(DOCX_TEXT.styledHidden);
  });

  it('reads TXT and MD as UTF-8, with a byte order mark dropped', async () => {
    const [txt] = await textOf(utf8.encode('\u{FEFF}Heures : 9 h à 17 h'), 'txt');
    expect(txt).toBe('Heures : 9 h à 17 h');
    const [md] = await textOf(utf8.encode('# Prix\n\n| Service | Prix |\n| --- | --- |\n| Plombage | 180 $ |\n'), 'md');
    expect(md).toContain('| Plombage | 180 $ |');
  });
});
