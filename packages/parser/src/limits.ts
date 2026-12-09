// The parser's own numbers: those 7.7 leaves open, each recorded in QUESTIONS.md. Every number the
// design gives comes from PARSER_LIMITS, DOCX_PREFLIGHT_LIMITS and UPLOAD_LIMITS in the contracts.

/**
 * The per-page OCR timeout the parser recommends to its callers (`ParseLimits.ocrPageTimeoutMs`):
 * 7.7 gives none (PARSER_LIMITS header). A clean page reads in about 0.4 s (12, "Parser"); a dense
 * 300-dpi scan several times slower. QUESTIONS.md Q2.
 */
export const OCR_PAGE_TIMEOUT_MS = 30_000;

/** Pages are rendered for OCR at this resolution, Tesseract's best, unless maxImagePixels allows less (Q3). */
export const OCR_RENDER_DPI = 300;

/** Below this resolution a page can't be read reliably: a page that only fits maxImagePixels below it is refused (Q3). */
export const OCR_MIN_DPI = 100;

/** An OCR confidence below this adds a warning (7.7 "Every file"; contracts Q97, the fake's choice; Q4). */
export const LOW_OCR_CONFIDENCE = 60;

/** The DOCX preflight's "large entries", whose compression ratio is capped (7.7 "ZIP bombs"; Q5). */
export const LARGE_ZIP_ENTRY_BYTES = 1_000_000;

/** `ExtractionSchema` accepts at most this many warnings (contracts Q97). */
export const MAX_WARNINGS = 1000;

/** Files that wait for a free child beyond those being parsed; past it the parser answers 429 (Q6). */
export const QUEUE_MAX = 8;

/** Bytes a child may write besides the text itself: JSON quoting, page records and warnings (Q7). */
export const OUTPUT_OVERHEAD_BYTES = 1_000_000;

/** How often the memory watchdog reads a child's resident memory from /proc. */
export const WATCHDOG_INTERVAL_MS = 20;

/**
 * Margin on top of the caller's `timeoutMs` that the `local` client waits for the parser's answer,
 * for the queue wait and the transfer, before it gives up with a VendorError `timeout`.
 */
export const CLIENT_ANSWER_MARGIN_MS = 30_000;

/** How long `check` waits for the parser's answer. */
export const CHECK_TIMEOUT_MS = 5_000;

/**
 * The deepest a DOCX part's elements may nest. Deeper is refused as `parse_limit_exceeded` before any
 * XML parser reads the part, by a scan that reads well-formed XML only (QUESTIONS.md Q23).
 */
export const XML_MAX_DEPTH = 512;
