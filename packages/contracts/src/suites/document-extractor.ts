// The DocumentExtractor contract (10.6; text extraction, 7.7). The parser service's `local`
// extractor passes it with real files (W1-PARSE), and so does FakeDocumentExtractor with files in
// its own format.
//
// The suite uses only the interface, the fixtures, and the driver of the subject's parser or vendor
// side, which does what the interface can't express: fail its next answer, or kill the parse of the
// next file. `options.create()` returns a fresh subject and its driver for every test. Every result the
// suite sees must parse with ExtractionSchema, with the `retryable` flag 7.7 gives its code and
// `killed` only for a kill, because it crosses the parser's process boundary (7.7 "Accepted risk"; Q16).

import { describe, expect } from '@devresponse/voice-testing';
import { PARSER_LIMITS } from '../constants.ts';
import { type DocErrorCode, isRetryableDocError } from '../documents.ts';
import {
  type DocumentExtractor,
  type ExtractableType,
  type Extraction,
  ExtractionSchema,
  type ParseLimits,
} from '../vendors/document-extractor.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

/**
 * Files the suite can't write itself, in the format the extractor reads: real PDFs and DOCX files
 * for `local`, the fake format for FakeDocumentExtractor. TXT and MD files the suite writes.
 */
export interface DocumentExtractorFixtures {
  /** A PDF of at least two pages, each with a text layer; `pageTexts[i]` is a phrase on page i + 1. */
  textPdf: { bytes: Uint8Array; pageTexts: string[] };
  /** A PDF whose page `scannedPage` (from 1) has no text layer, with `ocrText` printed on it. */
  scannedPdf: { bytes: Uint8Array; scannedPage: number; ocrText: string };
  /** A password-protected PDF (7.7). */
  encryptedPdf: Uint8Array;
  /**
   * A DOCX whose body contains `text`, with `headerText` found only in a page header or footer (7.7
   * "DOCX": read from the archive directly) and `hiddenText` found only in hidden text, Word's hidden
   * font (7.7 "Every file": dropped).
   */
  docx: { bytes: Uint8Array; text: string; headerText: string; hiddenText: string };
  /**
   * A DOCX whose archive directory fails the preflight (7.7 "ZIP bombs"; DOCX_PREFLIGHT_LIMITS), such
   * as one of more than DOCX_PREFLIGHT_LIMITS.MAX_ENTRIES entries.
   */
  docxBomb: Uint8Array;
}

/**
 * How the parser loses a file it took (7.7 "Parser service"): its timer kills the child (`timer`),
 * its memory watchdog kills it (`watchdog`), or its container dies at its memory limit, the backstop,
 * and the file with it (`container`).
 */
export type DocumentExtractorKill = 'timer' | 'watchdog' | 'container';

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs a driver method
 * an implementation may not give; one that can't lists the feature in `skip`.
 * - `failures`: `failNext`, a parser or vendor that fails before it takes the file.
 * - `kills`: `killNext`, a parse the parser kills or loses with its container. Only the parser has
 *   children to kill: `azure_di` lists it.
 */
export type DocumentExtractorFeature = 'failures' | 'kills';

/**
 * The extractor's parser or vendor side, bound to the subject. The `local` adapter implements it over
 * a fake of the parser's endpoint, an `azure_di` adapter over its HTTP-level vendor fake;
 * FakeDocumentExtractor's run implements it over the fake's controls. Its methods belong to the
 * suite's features (DocumentExtractorFeature). They may return a promise, which the suite awaits;
 * their results are not used.
 */
export interface DocumentExtractorDriver {
  /**
   * Feature `failures`: makes the parser or vendor fail the subject's next request, whatever it is
   * (`extract`, `ocr` or `check`), before it takes any file, in the way `kind` names: a refused
   * connection or a 503 for `unavailable`; no answer in time for `timeout`; for `quota`, an exhausted
   * quota or credit in the form the vendor sends it (such as a 402, a 429 whose body names the quota
   * as OpenAI's `insufficient_quota` does, or another status whose body says so; Q6, Q194); a plain
   * 429 for `rate_limited`; 401 for `auth`.
   */
  failNext?(kind: VendorFailureKind): unknown;
  /**
   * Feature `kills`: the parser takes the subject's next file (`extract` or `ocr`) and loses it, in
   * the way `by` names (DocumentExtractorKill).
   */
  killNext?(by: DocumentExtractorKill): unknown;
}

/** How documentExtractorContract reaches the extractor under test, and the features it can't support. */
export interface DocumentExtractorContractOptions extends SkipOption<DocumentExtractorFeature> {
  /** A fresh extractor and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<DocumentExtractor, DocumentExtractorDriver>;
  fixtures: DocumentExtractorFixtures;
  /** The limits every call uses, unless a test sets one of them. Default: those of 7.7 and generous caps. */
  limits?: Partial<ParseLimits>;
  /** Milliseconds allowed per test, for slow parsers or OCR. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<DocumentExtractor, DocumentExtractorDriver>;
type ExtractFile = Parameters<DocumentExtractor['extract']>[0];
type OcrFile = Parameters<DocumentExtractor['ocr']>[0];

/**
 * The failures a parser or vendor causes: every VendorFailureKind except `invalid_request` and
 * `not_found`, which come from our own requests. `quota` is one (Q6): an adapter that reports a
 * vendor's exhausted quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

/**
 * Each way the parser loses a file, and the code it is reported with: `processing_timeout` for the
 * timer, `internal_error` for the watchdog and for a file lost with its container (ExtractionSchema).
 */
const KILLS: ReadonlyArray<{ by: DocumentExtractorKill; code: DocErrorCode; what: string }> = [
  { by: 'timer', code: 'processing_timeout', what: 'its timer killed' },
  { by: 'watchdog', code: 'internal_error', what: 'its memory watchdog killed' },
  { by: 'container', code: 'internal_error', what: 'it lost with its container' },
];

/**
 * 7.7, "Limits, to tune on real files": 60 s per document for text, 512 MB per child, about 16
 * megapixels. The per-page OCR timeout and the page and character caps have no number in 7.7: these
 * are generous for a test run.
 */
const DEFAULT_LIMITS: ParseLimits = {
  timeoutMs: PARSER_LIMITS.DOCUMENT_TIMEOUT_MS,
  ocrPageTimeoutMs: 30_000,
  memoryMb: PARSER_LIMITS.CHILD_MEMORY_MIN_BYTES / 1_000_000,
  maxPages: 1000,
  maxChars: 5_000_000,
  maxImagePixels: PARSER_LIMITS.MAX_IMAGE_PIXELS,
};

const utf8 = new TextEncoder();
/** Bytes that are no PDF, no ZIP and no UTF-8. */
const JUNK = Uint8Array.from([0x00, 0xff, 0xfe, 0x13, 0x37, 0xc3, 0x28, 0x00, 0x9f, 0x92, 0x96, 0x00]);
/** Zero-width and bidirectional control characters, and the BOM, that normalization removes (7.7, "Every file"). */
const INVISIBLE = /[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}\u{2066}-\u{2069}\u{FEFF}]/u;

export function documentExtractorContract(name: string, options: DocumentExtractorContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: DocumentExtractorFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(
      options.skip,
      skipped,
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            return instance;
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };
  const { fixtures } = options;
  const limits = (overrides: Partial<ParseLimits> = {}): ParseLimits => ({
    ...DEFAULT_LIMITS,
    ...options.limits,
    ...overrides,
  });
  /** `extract` on a fresh subject, with every file's languages, checked as the runner checks it. */
  const extract = async (
    create: () => Promise<Instance>,
    bytes: Uint8Array,
    type: ExtractableType,
    overrides: Partial<ParseLimits> = {},
  ): Promise<Extraction> => {
    const { subject } = await create();
    return checked(await subject.extract({ bytes, type, langs: ['en', 'fr'] }, limits(overrides)));
  };
  /** The text PDF and the scanned page, as `extract` and `ocr` take them. */
  const textFile: ExtractFile = { bytes: fixtures.textPdf.bytes, type: 'pdf', langs: ['en'] };
  const scanFile: OcrFile = {
    bytes: fixtures.scannedPdf.bytes,
    pages: [fixtures.scannedPdf.scannedPage],
    langs: ['en', 'fr'],
  };

  describe(`DocumentExtractor contract: ${name}`, () => {
    test('has the id local or azure_di (7.7)', async (create) => {
      const { subject } = await create();
      expect(['local', 'azure_di']).toContain(subject.id);
    });

    test('reads every page of a PDF in order, from its text layer (7.7, "PDF with text")', async (create) => {
      const result = await extract(create, fixtures.textPdf.bytes, 'pdf');
      if (!result.ok) throw new Error(`expected text, got ${result.code}`);
      expect(result.pages.map((page) => page.n)).toEqual(result.pages.map((_, i) => i + 1));
      expect(result.pages.length).toBeGreaterThanOrEqual(fixtures.textPdf.pageTexts.length);
      fixtures.textPdf.pageTexts.forEach((phrase, i) => {
        expect(flat(result.pages[i]?.text ?? '')).toContain(flat(phrase));
      });
      for (const page of result.pages) {
        expect(page.source).toBe('text');
        expect(page.needsOcr ?? false).toBe(false);
      }
    });

    test('reads a DOCX (7.7, "DOCX")', async (create) => {
      const result = await extract(create, fixtures.docx.bytes, 'docx');
      if (!result.ok) throw new Error(`expected text, got ${result.code}`);
      expect(flat(result.pages.map((page) => page.text).join('\n'))).toContain(flat(fixtures.docx.text));
      expect(result.pages.every((page) => page.source === 'text')).toBe(true);
    });

    test('reads the text of DOCX page headers and footers (7.7, "DOCX")', async (create) => {
      const result = await extract(create, fixtures.docx.bytes, 'docx');
      if (!result.ok) throw new Error(`expected text, got ${result.code}`);
      expect(flat(result.pages.map((page) => page.text).join('\n'))).toContain(flat(fixtures.docx.headerText));
    });

    test('drops hidden Word text, so that hidden instructions never reach the agent (7.7, "Every file")', async (create) => {
      const result = await extract(create, fixtures.docx.bytes, 'docx');
      if (!result.ok) throw new Error(`expected text, got ${result.code}`);
      const text = flat(result.pages.map((page) => page.text).join('\n'));
      expect(text).toContain(flat(fixtures.docx.text));
      expect(text).not.toContain(flat(fixtures.docx.hiddenText));
    });

    test('reads TXT and MD files as UTF-8 text (7.7, "TXT, MD")', async (create) => {
      const text = 'Ouvert du lundi au vendredi, de 9 h à 17 h. Nettoyage : 120 $.';
      for (const [type, body] of [
        ['txt', text],
        ['md', `# Heures\n\n- ${text}\n`],
      ] as const) {
        const result = await extract(create, utf8.encode(body), type);
        if (!result.ok) throw new Error(`expected text from ${type}, got ${result.code}`);
        expect(result.pages.map((page) => page.text).join('\n')).toContain(text);
        expect(result.pages.every((page) => page.source === 'text' && page.needsOcr !== true)).toBe(true);
      }
    });

    test('normalizes text: NFKC, without zero-width or bidirectional control characters (7.7, "Every file")', async (create) => {
      const source = 'Price\u{200B} list: \u{FB01}ve\u{202E} dollars\u{2066} a visit';
      const result = await extract(create, utf8.encode(source), 'txt');
      if (!result.ok) throw new Error(`expected text, got ${result.code}`);
      const text = result.pages.map((page) => page.text).join('\n');
      expect(text).toContain('Price list: five dollars a visit');
      expect(INVISIBLE.test(text)).toBe(false);
    });

    for (const type of ['txt', 'md'] as const) {
      test(`fails a ${type.toUpperCase()} file with a NUL byte as corrupt_file, final (7.7, "TXT, MD")`, async (create) => {
        expectFailure(await extract(create, utf8.encode('Open daily\u0000 from 9 to 5'), type), 'corrupt_file');
      });

      test(`fails a ${type.toUpperCase()} file that isn't UTF-8 as corrupt_file, final (7.7, "TXT, MD")`, async (create) => {
        const latin1 = Uint8Array.from([0x4f, 0x70, 0x65, 0x6e, 0x20, 0xc3, 0x28, 0x20, 0xe9]);
        expectFailure(await extract(create, latin1, type), 'corrupt_file');
      });
    }

    for (const type of ['pdf', 'docx', 'txt', 'md'] as const) {
      test(`fails an empty ${type.toUpperCase()} file as empty_file, final (7.7, "Errors")`, async (create) => {
        expectFailure(await extract(create, new Uint8Array(0), type), 'empty_file');
      });
    }

    for (const type of ['pdf', 'docx'] as const) {
      test(`fails bytes that are no ${type.toUpperCase()} as corrupt_file, final (7.7, "Errors")`, async (create) => {
        expectFailure(await extract(create, JUNK, type), 'corrupt_file');
      });
    }

    test('fails a password-protected PDF as encrypted_file, final (7.7, "Password-protected PDF")', async (create) => {
      expectFailure(await extract(create, fixtures.encryptedPdf, 'pdf'), 'encrypted_file');
    });

    test('fails a document of more pages than maxPages as parse_limit_exceeded, final at once (7.7, "Limits"; Q16)', async (create) => {
      expectFailure(await extract(create, fixtures.textPdf.bytes, 'pdf', { maxPages: 1 }), 'parse_limit_exceeded');
    });

    test('fails a DOCX its preflight refuses as parse_limit_exceeded, final at once (7.7, "ZIP bombs"; Q16)', async (create) => {
      expectFailure(await extract(create, fixtures.docxBomb, 'docx'), 'parse_limit_exceeded');
    });

    test('fails OCR of a page image over maxImagePixels as parse_limit_exceeded, final at once (7.7, "Limits"; Q16)', async (create) => {
      const { subject } = await create();
      const result = checked(await subject.ocr(scanFile, limits({ maxImagePixels: 1 })));
      expectFailure(result, 'parse_limit_exceeded');
    });

    test('fails text longer than maxChars as content_too_large, final at once (7.7, "Limits"; Q16)', async (create) => {
      const long = 'Teeth cleaning costs 120 dollars. '.repeat(100);
      expectFailure(await extract(create, utf8.encode(long), 'txt', { maxChars: 500 }), 'content_too_large');
    });

    test('fails OCR text longer than maxChars as content_too_large, final at once (7.7, "Limits"; Q16)', async (create) => {
      const { subject } = await create();
      expectFailure(checked(await subject.ocr(scanFile, limits({ maxChars: 1 }))), 'content_too_large');
    });

    test('fails a file with no text as no_extractable_text, final (7.7, "Errors")', async (create) => {
      expectFailure(await extract(create, utf8.encode(' \n\t\u{200B}\n  '), 'txt'), 'no_extractable_text');
    });

    test('refuses limits that ParseLimitsSchema rejects, as a VendorError invalid_request (7.7, "Limits"; Q16)', async (create) => {
      const { subject } = await create();
      const { ocrPageTimeoutMs: _, ...withoutOcrTimeout } = limits();
      const refused: ParseLimits[] = [
        { ...limits(), timeoutMs: 0 },
        { ...limits(), ocrPageTimeoutMs: -1 },
        { ...limits(), memoryMb: 1.5 },
        { ...limits(), maxPages: Number.POSITIVE_INFINITY },
        withoutOcrTimeout as ParseLimits,
        { ...limits(), retries: 3 } as ParseLimits,
      ];
      const file: ExtractFile = { bytes: utf8.encode('Open daily from 9 to 5'), type: 'txt', langs: ['en'] };
      const invalid = { name: 'VendorError', kind: 'invalid_request', adapter: subject.id };
      for (const bad of refused) {
        expect(await rejection(subject.extract(file, bad))).toEqual(invalid);
        expect(await rejection(subject.ocr(scanFile, bad))).toEqual(invalid);
      }
    });

    test('flags a PDF page without a text layer for OCR (7.7, "Scanned PDF pages")', async (create) => {
      const result = await extract(create, fixtures.scannedPdf.bytes, 'pdf');
      if (!result.ok) throw new Error(`expected pages, got ${result.code}`);
      const scanned = result.pages.find((page) => page.n === fixtures.scannedPdf.scannedPage);
      expect(scanned?.needsOcr).toBe(true);
    });

    test('ocr reads only the pages asked for, with source ocr and a confidence from 0 to 100 (7.7, "Scanned PDF pages")', async (create) => {
      const { subject } = await create();
      const { scannedPage, ocrText } = fixtures.scannedPdf;
      const result = checked(await subject.ocr(scanFile, limits()));
      if (!result.ok) throw new Error(`expected OCR text, got ${result.code}`);
      expect(result.pages.map((page) => page.n)).toEqual([scannedPage]);
      const [page] = result.pages;
      expect(page?.source).toBe('ocr');
      expect(flat(page?.text ?? '')).toContain(flat(ocrText));
      expect(page?.confidence).toBeGreaterThanOrEqual(0);
      expect(page?.confidence).toBeLessThanOrEqual(100);
    });

    for (const { by, code, what } of KILLS) {
      test(
        `reports a parse ${what} as a killed ${code}, retryable and never thrown, each time, and the next try reads the file (7.7, "Parser service"; Q16)`,
        async (create) => {
          const { subject, driver } = await create();
          const killNext = driverMethod(driver, 'killNext');
          // W1-KNOW counts the kills of a document (PARSER_LIMITS.KILLS_BEFORE_FAILURE), so each is reported.
          for (let kill = 0; kill < PARSER_LIMITS.KILLS_BEFORE_FAILURE; kill += 1) {
            await killNext(by);
            expectKill(checked(await subject.extract(textFile, limits())), code);
          }
          await killNext(by);
          expectKill(checked(await subject.ocr(scanFile, limits())), code);
          expect(checked(await subject.extract(textFile, limits())).ok).toBe(true);
          expect(checked(await subject.ocr(scanFile, limits())).ok).toBe(true);
        },
        'kills',
      );
    }

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a parser ${kind} failure before it takes the file as a VendorError of that kind, naming the adapter (7.3; Q6, Q16)`,
        async (create) => {
          const { subject, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          const failure = { name: 'VendorError', kind, adapter: subject.id };
          await failNext(kind);
          expect(await rejection(subject.extract(textFile, limits()))).toEqual(failure);
          await failNext(kind);
          expect(await rejection(subject.ocr(scanFile, limits()))).toEqual(failure);
        },
        'failures',
      );
    }

    test('check resolves while the parser answers (13.4; Q13)', async (create) => {
      const { subject } = await create();
      expect(await subject.check()).toBeUndefined();
    });

    for (const kind of VENDOR_FAILURES) {
      test(
        `check reports a parser ${kind} failure as a VendorError of that kind, naming the adapter (13.4; Q13)`,
        async (create) => {
          const { subject, driver } = await create();
          await driverMethod(driver, 'failNext')(kind);
          expect(await rejection(subject.check())).toEqual({ name: 'VendorError', kind, adapter: subject.id });
        },
        'failures',
      );
    }

    test(
      'check resolves again once the parser recovers: it keeps no failure (7.3, "one probe is allowed through")',
      async (create) => {
        const { subject, driver } = await create();
        await driverMethod(driver, 'failNext')('unavailable');
        expect(await rejection(subject.check())).not.toBeNull();
        expect(await subject.check()).toBeUndefined();
      },
      'failures',
    );
  });
}

/**
 * Checks a result as the runner checks what crosses the parser's process boundary (Q16): it parses
 * with ExtractionSchema, a failure's `retryable` is the flag 7.7 gives its code, and only a
 * `processing_timeout` or an `internal_error` is a kill.
 */
function checked(result: Extraction): Extraction {
  const parsed = ExtractionSchema.safeParse(result);
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`);
  expect(problems).toEqual([]);
  if (!result.ok) expect({ code: result.code, retryable: result.retryable }).toEqual(flagged(result.code));
  return result;
}

/**
 * Asserts a failure the parser reported itself, not a kill: its code, and the `retryable` flag 7.7
 * gives the code (final, for every code the suite expects).
 */
function expectFailure(result: Extraction, code: DocErrorCode): void {
  expect(result).toEqual({ ok: false, ...flagged(code), killed: false });
}

/** Asserts a kill (7.7 "Parser service"): its code, retryable, and `killed`, for W1-KNOW to count. */
function expectKill(result: Extraction, code: DocErrorCode): void {
  expect(result).toEqual({ ok: false, ...flagged(code), killed: true });
}

function flagged(code: DocErrorCode): { code: DocErrorCode; retryable: boolean } {
  return { code, retryable: isRetryableDocError(code) };
}

/** Text compared loosely: case, spacing and Unicode forms vary between parsers and OCR. */
function flat(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}
