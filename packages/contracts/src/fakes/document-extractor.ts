// A DocumentExtractor for tests (10.6; text extraction, 7.7). Parsing real PDF and DOCX files is out
// of scope for a fake, so it reads a tiny format of its own, described on FakeDocumentExtractor.
// Like every vendor fake it is provisional until phase 0's recorded traffic replaces it (20.1 row 1).

import type { DocumentLang } from '../common.ts';
import { type DocErrorCode, isRetryableDocError } from '../documents.ts';
import type { DocumentExtractorKill } from '../suites/document-extractor.ts';
import {
  type DocumentExtractor,
  type ExtractableType,
  ExtractableTypeSchema,
  type ExtractedPage,
  type Extraction,
  ExtractionSchema,
  type ParseLimits,
  ParseLimitsSchema,
} from '../vendors/document-extractor.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

/**
 * The markers of the fake format: a first line that makes a file encrypted, a first line that makes
 * a DOCX fail its preflight, a first line that makes a page scanned, and the starts of the DOCX lines
 * that are hidden text and page header or footer text.
 */
export const FAKE_DOCUMENT_MARKERS = {
  encrypted: '%FAKE-ENCRYPTED',
  zipBomb: '%FAKE-ZIP-BOMB',
  scanned: '%FAKE-SCANNED',
  hidden: '%FAKE-HIDDEN',
  header: '%FAKE-HEADER',
} as const;

/** The pixels of a page's image when its marker names none: a letter page at 300 dpi, 2,550 by 3,300. */
export const FAKE_PAGE_IMAGE_PIXELS = 8_415_000;

/**
 * A page for `encodeFakeDocument`: its text layer, or a scanned page with no text layer, what OCR reads
 * on it, its OCR confidence (a whole number from 0 to 100) and the pixels of its image.
 */
export type FakeDocumentPage = string | { ocrText: string; confidence?: number; pixels?: number };

/**
 * Writes a `pdf` or `docx` file in the fake format: pages joined by form feeds, scanned pages marked.
 * `encrypted` makes it password-protected; `zipBomb` makes a DOCX whose preflight fails (7.7 "ZIP bombs").
 */
export function encodeFakeDocument(
  pages: readonly FakeDocumentPage[],
  options: { encrypted?: boolean; zipBomb?: boolean } = {},
): Uint8Array {
  if (options.encrypted === true && options.zipBomb === true) {
    throw new Error('a fake document is encrypted or a ZIP bomb, not both: its first line decides');
  }
  const body = pages
    .map((page) => {
      if (typeof page === 'string') return page;
      const { confidence, pixels } = page;
      if (confidence !== undefined && !(Number.isInteger(confidence) && confidence >= 0 && confidence <= 100)) {
        throw new Error(`an OCR confidence is a whole number from 0 to 100, not ${confidence}`);
      }
      if (pixels !== undefined && !(Number.isInteger(pixels) && pixels > 0)) {
        throw new Error(`an image has a whole, positive number of pixels, not ${pixels}`);
      }
      const marks = `${confidence === undefined ? '' : ` ${confidence}`}${pixels === undefined ? '' : ` px=${pixels}`}`;
      return `${FAKE_DOCUMENT_MARKERS.scanned}${marks}\n${page.ocrText}`;
    })
    .join('\f');
  const first = options.zipBomb
    ? FAKE_DOCUMENT_MARKERS.zipBomb
    : options.encrypted
      ? FAKE_DOCUMENT_MARKERS.encrypted
      : null;
  return new TextEncoder().encode(first === null ? body : `${first}\n${body}`);
}

export interface FakeDocumentExtractorOptions {
  /** Default `local`. */
  id?: DocumentExtractor['id'];
  /** The OCR confidence of a scanned page whose marker names none. Default 90. */
  ocrConfidence?: number;
  /** OCR below this confidence adds a warning (7.7, "Every file"). Default 60. */
  lowConfidence?: number;
}

/** The methods a planned outcome can name: an error code or a kill only `extract` and `ocr`, a thrown VendorError any. */
type ExtractorMethod = 'extract' | 'ocr' | 'check';
type ReadMethod = Exclude<ExtractorMethod, 'check'>;
/** A planned outcome: a code the parser reports itself, a kill, or a VendorError thrown before the parser takes the file. */
type Plan = { code: DocErrorCode } | { kill: DocumentExtractorKill } | { error: VendorError };
type FakePage = { n: number; text: string; scan: { ocrText: string; confidence: number } | null; pixels: number };

const SCANNED_LINE = /^%FAKE-SCANNED(?: (\d{1,3}))?(?: px=(\d+))?(?:\r?\n|$)/;
/** Unicode format characters: zero-width and bidirectional controls, the BOM, tag characters (7.7, "Every file"). */
const FORMAT_CHARACTERS = /\p{Cf}/gu;
/** The confidence OCR gives a page that has a text layer anyway. */
const TEXT_PAGE_CONFIDENCE = 99;
/** ExtractionSchema takes at most this many warnings: the last one then counts the pages it leaves out. */
const MAX_WARNINGS = 1000;

/**
 * Reads the fake format:
 *
 * - Every file is strict UTF-8, as 7.7 asks of TXT and MD: invalid UTF-8 or a NUL byte is
 *   `corrupt_file`; zero bytes are `empty_file`. `txt` and `md` are one page holding the whole text,
 *   where markers and form feeds are plain text.
 * - `pdf` and `docx`: a first line of `%FAKE-ENCRYPTED` is `encrypted_file`. Form feeds (`\f`)
 *   separate pages, numbered from 1. A page whose first line is `%FAKE-SCANNED`, optionally followed
 *   by a confidence from 0 to 100 and the pixels of its image (`%FAKE-SCANNED 45 px=8415000`), has no
 *   text layer: `extract` returns it with empty text and `needsOcr`, and `ocr` reads the rest of the
 *   page. Every other page's image has FAKE_PAGE_IMAGE_PIXELS. `ocr` takes no type and reads every
 *   file this way. `encodeFakeDocument` writes the format.
 * - `docx`: a first line of `%FAKE-ZIP-BOMB` is an archive the preflight refuses (7.7 "ZIP bombs").
 *   A line of a text page that starts with `%FAKE-HIDDEN` is hidden text, as Word's hidden font makes
 *   it, and `extract` drops it; one that starts with `%FAKE-HEADER` is page header or footer text, and
 *   `extract` reads it without the marker (7.7, "DOCX" and "Every file"). In other types, and to `ocr`,
 *   the markers are plain text.
 * - Text is normalized as 7.7 asks: NFKC, and every Unicode format character removed (zero-width
 *   and bidirectional controls among them).
 * - Limits are checked with ParseLimitsSchema first: limits it refuses, such as a zero timeout, throw
 *   VendorError `invalid_request` before the file is read (Q16). Then, as limits checked before
 *   parsing, final at once: more pages than `maxPages`, a DOCX ZIP bomb, and, for `ocr`, a page image
 *   of more than `maxImagePixels`, are `parse_limit_exceeded`. Output of more characters (UTF-16 code
 *   units) than `maxChars` is `content_too_large`, final at once; no text at all, with no page left
 *   for OCR, is `no_extractable_text`. `timeoutMs`, `ocrPageTimeoutMs` and `memoryMb` aren't
 *   modelled: plan a kill with `killNext`.
 * - `ocr` returns the requested pages, each once and in page order, with `source: 'ocr'` and a
 *   confidence. A page OCR reads nothing on, or reads below `lowConfidence`, adds a warning; deciding
 *   that a whole document has no text is the caller's. A page number outside the document is the
 *   caller's mistake: VendorError `invalid_request`, as the parser's endpoint would answer 400.
 *
 * Every result parses with ExtractionSchema, as the runner checks what crosses the parser's process
 * boundary (7.7 "Accepted risk"; Q16): past 1,000 warnings, the last one counts the rest. Each failure
 * carries the `retryable` flag 7.7 gives its code (`isRetryableDocError`), and `killed` only when
 * planned with `killNext`: the extractor keeps no count of kills, which W1-KNOW makes. `check` reads
 * no file (13.4); it fails only as planned.
 *
 * Test controls: `calls`, `checkCount`, `failNext` (returns an error code), `killNext` (a killed
 * parse), `throwNext` and `throwAlways` (throw a VendorError, as an unreachable parser or vendor
 * would), `recover`.
 */
export class FakeDocumentExtractor implements DocumentExtractor {
  readonly id: DocumentExtractor['id'];
  readonly #ocrConfidence: number;
  readonly #lowConfidence: number;
  readonly #calls: Array<{ method: ReadMethod; type: ExtractableType | null; pages: number[] }> = [];
  #planned: Array<{ plan: Plan; method: ExtractorMethod | undefined; left: number }> = [];
  #checks = 0;

  constructor(options: FakeDocumentExtractorOptions = {}) {
    this.id = options.id ?? 'local';
    this.#ocrConfidence = options.ocrConfidence ?? 90;
    this.#lowConfidence = options.lowConfidence ?? 60;
  }

  async extract(
    file: { bytes: Uint8Array; type: ExtractableType; langs: DocumentLang[] },
    limits: ParseLimits,
  ): Promise<Extraction> {
    this.#calls.push({ method: 'extract', type: file.type, pages: [] });
    const planned = this.#plannedOutcome('extract');
    if (planned !== null) return planned;
    this.#checkLimits(limits);
    if (!ExtractableTypeSchema.safeParse(file.type).success) return failure('unsupported_file_type');
    const parsed = parse(file.bytes, file.type, this.#ocrConfidence);
    if (!Array.isArray(parsed)) return parsed;
    if (parsed.length > limits.maxPages) return failure('parse_limit_exceeded');
    const pages = parsed.map(
      (page): ExtractedPage =>
        page.scan === null
          ? { n: page.n, text: page.text, source: 'text' }
          : { n: page.n, text: '', source: 'text', needsOcr: true },
    );
    if (characters(pages) > limits.maxChars) return failure('content_too_large');
    if (pages.every((page) => page.needsOcr !== true && page.text.trim() === '')) {
      return failure('no_extractable_text');
    }
    return success(pages, []);
  }

  async ocr(
    file: { bytes: Uint8Array; pages: number[]; langs: DocumentLang[] },
    limits: ParseLimits,
  ): Promise<Extraction> {
    this.#calls.push({ method: 'ocr', type: null, pages: [...file.pages] });
    const planned = this.#plannedOutcome('ocr');
    if (planned !== null) return planned;
    this.#checkLimits(limits);
    const parsed = parse(file.bytes, 'pdf', this.#ocrConfidence);
    if (!Array.isArray(parsed)) return parsed;
    if (parsed.length > limits.maxPages) return failure('parse_limit_exceeded');
    const wanted = [...new Set(file.pages)].sort((a, b) => a - b);
    const outside = wanted.find((n) => !Number.isInteger(n) || n < 1 || n > parsed.length);
    if (outside !== undefined) throw this.#invalid(`page ${outside} is not in this ${parsed.length}-page document`);
    const read = wanted.flatMap((n) => parsed[n - 1] ?? []);
    if (read.some((page) => page.pixels > limits.maxImagePixels)) return failure('parse_limit_exceeded');
    const pages: ExtractedPage[] = [];
    const warnings: string[] = [];
    for (const page of read) {
      const { n } = page;
      const text = page.scan === null ? page.text : normalize(page.scan.ocrText);
      const confidence = page.scan === null ? TEXT_PAGE_CONFIDENCE : page.scan.confidence;
      pages.push({ n, text, source: 'ocr', confidence });
      if (text.trim() === '') warnings.push(`page ${n}: OCR found no text`);
      else if (confidence < this.#lowConfidence) warnings.push(`page ${n}: low OCR confidence (${confidence})`);
    }
    if (characters(pages) > limits.maxChars) return failure('content_too_large');
    return success(pages, warnings);
  }

  async check(): Promise<void> {
    this.#checks += 1;
    this.#plannedOutcome('check');
  }

  /** Test control: every `extract` and `ocr` call, oldest first: the method, the file type (`extract`) and the pages asked for (`ocr`). */
  get calls(): Array<{ method: ReadMethod; type: ExtractableType | null; pages: number[] }> {
    return this.#calls.map((call) => ({ ...call, pages: [...call.pages] }));
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#checks;
  }

  /**
   * Test control: the next `times` calls of `extract` or `ocr` (default 1; of `method` only, when
   * given) return this error code, as the parser reports it itself, whatever the file: with the
   * `retryable` flag 7.7 gives it, and not killed.
   */
  failNext(code: DocErrorCode, options: { times?: number; method?: ReadMethod } = {}): void {
    this.#planned.push({ plan: { code }, method: options.method, left: options.times ?? 1 });
  }

  /**
   * Test control: the parser takes the next `times` files of `extract` or `ocr` (default 1; of
   * `method` only, when given) and loses them (7.7 "Parser service"; Q16): its timer kills the child
   * (`processing_timeout`), its memory watchdog kills it, or its container dies at its memory limit
   * with the file (`internal_error`, as the `local` adapter reports it rather than throwing). Each is
   * a killed failure with the `retryable` flag 7.7 gives its code.
   */
  killNext(by: DocumentExtractorKill, options: { times?: number; method?: ReadMethod } = {}): void {
    this.#planned.push({ plan: { kill: by }, method: options.method, left: options.times ?? 1 });
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given, `check` included)
   * throw `failure`: a VendorError of that kind naming this adapter, or the given error itself, as a
   * parser or vendor that fails before it takes the file.
   */
  throwNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: ExtractorMethod } = {},
  ): void {
    this.#planned.push({ plan: { error: this.#error(failure) }, method: options.method, left: options.times ?? 1 });
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  throwAlways(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { method?: ExtractorMethod } = {},
  ): void {
    this.#planned.push({
      plan: { error: this.#error(failure) },
      method: options.method,
      left: Number.POSITIVE_INFINITY,
    });
  }

  /** Test control: cancels every planned outcome. */
  recover(): void {
    this.#planned = [];
  }

  /** A planned failed Extraction, or null; throws a planned VendorError. `check` takes only thrown ones. */
  #plannedOutcome(method: ExtractorMethod): Extraction | null {
    const entry = this.#planned.find(
      (p) => p.left > 0 && (p.method === undefined || p.method === method) && (method !== 'check' || 'error' in p.plan),
    );
    if (entry === undefined) return null;
    entry.left -= 1;
    const { plan } = entry;
    if ('error' in plan) throw plan.error;
    if ('kill' in plan) return failure(plan.kill === 'timer' ? 'processing_timeout' : 'internal_error', true);
    return failure(plan.code);
  }

  #checkLimits(limits: ParseLimits): void {
    const checked = ParseLimitsSchema.safeParse(limits);
    if (checked.success) return;
    const problems = checked.error.issues.map(
      (issue) => `${issue.path.map(String).join('.') || 'limits'}: ${issue.message}`,
    );
    throw this.#invalid(`limits refused (${problems.join('; ')})`);
  }

  #error(failure: VendorFailureKind | VendorError): VendorError {
    if (typeof failure !== 'string') return failure;
    return new VendorError({ kind: failure, adapter: this.id, message: `injected ${failure} failure` });
  }

  #invalid(message: string): VendorError {
    return new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message });
  }
}

/** A failure with the flag 7.7 gives its code; `killed` for a parse the parser killed or lost. */
function failure(code: DocErrorCode, killed = false): Extraction {
  return ExtractionSchema.parse({ ok: false, code, retryable: isRetryableDocError(code), killed });
}

/** A success as ExtractionSchema takes it: past MAX_WARNINGS, the last warning counts the rest. */
function success(pages: ExtractedPage[], warnings: string[]): Extraction {
  const kept =
    warnings.length <= MAX_WARNINGS
      ? warnings
      : [...warnings.slice(0, MAX_WARNINGS - 1), `${warnings.length - (MAX_WARNINGS - 1)} more pages with warnings`];
  return ExtractionSchema.parse({ ok: true, pages, warnings: kept });
}

/** The file's pages, or the failure that stops it from being read. */
function parse(bytes: Uint8Array, type: ExtractableType, ocrConfidence: number): FakePage[] | Extraction {
  if (bytes.length === 0) return failure('empty_file');
  if (bytes.includes(0)) return failure('corrupt_file');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return failure('corrupt_file');
  }
  if (type === 'txt' || type === 'md') {
    return [{ n: 1, text: normalize(text), scan: null, pixels: FAKE_PAGE_IMAGE_PIXELS }];
  }
  const first = text.split(/\r?\n/, 1)[0];
  if (type === 'docx' && first === FAKE_DOCUMENT_MARKERS.zipBomb) return failure('parse_limit_exceeded');
  if (first === FAKE_DOCUMENT_MARKERS.encrypted) return failure('encrypted_file');
  return text.split('\f').map((page, index): FakePage => {
    const marker = SCANNED_LINE.exec(page);
    if (marker === null) {
      const read = type === 'docx' ? docxText(page) : page;
      return { n: index + 1, text: normalize(read), scan: null, pixels: FAKE_PAGE_IMAGE_PIXELS };
    }
    const confidence = marker[1] === undefined ? ocrConfidence : Math.min(Number(marker[1]), 100);
    const pixels = marker[2] === undefined ? FAKE_PAGE_IMAGE_PIXELS : Number(marker[2]);
    return { n: index + 1, text: '', scan: { ocrText: page.slice(marker[0].length), confidence }, pixels };
  });
}

/**
 * A DOCX page as the parser reads it (7.7): without its hidden lines, so hidden text never reaches
 * the agent, and with its header and footer lines, read without their marker.
 */
function docxText(page: string): string {
  const { hidden, header } = FAKE_DOCUMENT_MARKERS;
  return page
    .split('\n')
    .filter((line) => !line.startsWith(hidden))
    .map((line) => (line.startsWith(header) ? line.slice(header.length).trimStart() : line))
    .join('\n');
}

function normalize(text: string): string {
  return text.normalize('NFKC').replace(FORMAT_CHARACTERS, '');
}

function characters(pages: ExtractedPage[]): number {
  return pages.reduce((total, page) => total + page.text.length, 0);
}
