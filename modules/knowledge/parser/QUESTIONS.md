# W1-PARSE questions

Questions the design (7.7, 12, 16) and the contracts don't answer, with the reading this package takes (AGENTS.md rule 9). The most conservative reading is built; anything marked **For Yuri** needs a decision.

### Q1. What do the parser's private endpoints look like?

**Design.** 7.7 "Where": "reachable only over the private network". The brief: the wire format is W1-PARSE's, JSON in camelCase, checked with `ExtractionSchema` on the client's side; the routes never join `/v1/openapi.json` (briefs QUESTIONS.md Q16).

**Reading.** `GET /check`, `POST /extract` and `POST /ocr`, declared with `@hono/zod-openapi` in `src/app.ts` (not `routes.ts`, which the edge would discover). The file is the body, as `application/octet-stream`; the parameters are one JSON header, `x-voice-parse`, so the file is never base64-encoded. 400 for parameters the schemas refuse, before the file is read; 429 when too many files wait (Q6); 503 while draining.

### Q2. What is the per-page OCR timeout?

**Design.** 7.7 "a per-page timeout for OCR", no number (`PARSER_LIMITS` header).

**Reading.** The caller passes it (`ParseLimits.ocrPageTimeoutMs`); the parser recommends 30 s (`OCR_PAGE_TIMEOUT_MS`, the suite's default too). A clean page reads in about 0.4 s (12 "Parser"), so 30 s only stops a pathological page. A page that runs past it ends its tesseract worker and comes back with empty text, confidence 0 and a warning; the call still succeeds (7.7 "Partial success"). **Decided** (Yuri, 9 December 2026): 30 s.

### Q3. At what resolution are pages rendered for OCR, and when is a page image too big?

**Design.** 7.7: "images up to about 16 megapixels". Contracts Q95: in `ocr`, a page image over `maxImagePixels` is `parse_limit_exceeded`.

**Reading.** Pages render at 300 dpi, Tesseract's best, or lower so the image fits `maxImagePixels`. A page that would need less than 100 dpi to fit (a poster-sized page) fails the whole call as `parse_limit_exceeded`, final. A US Letter page at 300 dpi is 8.4 megapixels.

### Q4. What is a low OCR confidence?

**Design.** 7.7: "low-confidence pages add a warning", no threshold. Contracts Q97: the fake warns below 60.

**Reading.** Below 60, the fake's number (`LOW_OCR_CONFIDENCE`). A page where OCR reads nothing also gets a warning. **Decided** (Yuri, 9 December 2026): below 60.

### Q5. Which ZIP entries are "large", what ratio is the cap, and what code does the preflight fail with?

**Design.** 7.7 "ZIP bombs": "a ratio of 100–200:1 for large entries", no size for "large".

**Reading.** An entry of 1 MB or more uncompressed (`LARGE_ZIP_ENTRY_BYTES`) may not exceed 100:1 (`COMPRESSION_RATIO_LIMIT_MIN`, the stricter end). Every preflight limit (entries, total, ratio, overlapping entries) fails as `parse_limit_exceeded`, final (contracts Q16). An archive yauzl can't read, duplicate names, or an entry past the end are `corrupt_file`; an encrypted entry is `encrypted_file`.

### Q6. What happens to a third file while two are being parsed?

**Design.** 7.7 "one or two files at a time".

**Reading.** It waits; up to 8 files wait (`QUEUE_MAX`), and past that the parser answers 429, which the client throws as VendorError `rate_limited` (capacity, never a breaker). The default is two at a time (`PARSER_LIMITS.FILES_AT_ONCE_MAX`); `createParserApp({ filesAtOnce: 1 })` gives one.

### Q7. How large is a child's output cap, and what is overrunning it?

**Design.** 7.7 "JSON on stdout up to a byte cap", no number. Contracts Q16: overrunning `maxChars` is `content_too_large`.

**Reading.** Six bytes per character of `maxChars` (JSON escaping of the worst character) plus 1 MB for page records and warnings. A child past it is killed and the file fails as `content_too_large`, final and not `killed`: it is the output cap, not a runaway parse. A greeting's cap is its longest clip at the target rate (16-bit, in base64) plus the same 1 MB.

### Q8. External relationships: only hyperlinks. **Decided**

**Design.** 7.7 "XML" said "any relationship with `TargetMode="External"` (mammoth's CVE-2025-11849)" is refused. Word writes every web link in a document as an external `hyperlink` relationship, so that refused most real price lists. **Decided** (Yuri, 9 December 2026): refuse every external relationship except the hyperlink type, since mammoth never follows a link; the integrator changes 7.7.

**Reading.** Every relationships part in the archive is read as XML (whether mammoth reads it or not). A relationship with `TargetMode="External"` (the attribute's name and value in any case, character references decoded) refuses the file as `unsupported_file_type` unless its `Type` is exactly the hyperlink type, transitional or strict: an external image, OLE object, subdocument, frame or attached template is still refused. mammoth looks an id up whatever its relationship's type, so an external hyperlink's id may be used only by `w:hyperlink`, `a:hlinkClick` or `a:hlinkHover`; the same id anywhere else (`a:blip r:link`, `v:imagedata r:id`) is `unsupported_file_type`. mammoth's `externalFileAccess` is set to false (its default since 1.11.0) and images are never read. A link's address stays in the text as Markdown, `[our site](https://example.com/book)`, and is never followed.

Codes chosen for the other refusals: a part with `<!DOCTYPE` (or `<!ENTITY`) is `corrupt_file`, since Word never writes one; macro-enabled types, `vbaProject.bin`, OLE files (legacy `.doc`) and archives with no Word main document are `unsupported_file_type`; an OLE file whose directory names `EncryptedPackage` (a password-protected Word file) is `encrypted_file`. XML parts are checked in UTF-8 and UTF-16; a part that is not well-formed XML, or a UTF-16 part that mammoth reads as it is, is `corrupt_file` (Q23).

### Q9. What is a child that dies by itself?

**Design.** Contracts Q16 names three ways a parse is lost: the timer, the watchdog and the container.

**Reading.** A child that exits without an answer (a crash in a native module, a signal other than ours) is reported as a killed `internal_error`, retryable, so W1-KNOW counts it with the kills and stops at `PARSER_LIMITS.KILLS_BEFORE_FAILURE`: a file that crashes the parser can't be retried forever. A child that answers `internal_error` itself (an exception it caught) is not killed.

### Q10. What memory cap does a child get?

**Design.** 7.7 "512 MB–1 GB per child"; the caller passes `ParseLimits.memoryMb`.

**Reading.** `memoryMb`, never above `PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES`. The watchdog reads the child's resident memory (`VmRSS`) every 20 ms, so a child allocating very fast can pass the cap by a few tens of megabytes before it is killed; the container's own limit stays the backstop (7.7, *verify*). The parser's container needs room for two children at the cap plus the parent.

### Q11. What does the client do with an answer that fails `ExtractionSchema`?

**Design.** 7.7 "Accepted risk"; contracts Q16: the runner validates what crosses the boundary.

**Reading.** It returns a killed `internal_error`, never the answer: a compromised or broken parser is treated like a lost file, counted, and final after `KILLS_BEFORE_FAILURE`. A connection that drops after the request reached the parser is the same (contracts Q16, the container case); a refused connection or an unknown host is VendorError `unavailable`.

### Q12. What does the parser do for a PDF page pdf-inspector flags?

**Design.** 7.7 "Scanned PDF pages": pdf-inspector "flags pages without a usable text layer".

**Reading.** pdf-inspector's `extractPagesMarkdown` reads every page (there is no sample to configure in its Node API). A page it flags, or whose text layer pdf.js finds empty, is `needsOcr`; its pdf.js text is still returned (a broken font encoding is flagged with text). If pdf-inspector itself fails on a file pdf.js reads, only the empty-text rule applies. A PDF whose page tree states more pages than it has is read by the pages pdf.js finds.

### Q13. How is a DOCX returned, page by page?

**Design.** `Extraction.pages` is per page; a DOCX has no pages until Word lays it out.

**Reading.** One page, `n: 1`: header paragraphs, then the body as Markdown, then footer paragraphs, each distinct header and footer paragraph once. Footnotes and endnotes come from mammoth. Hidden text dropped (contracts Q94): runs with `w:vanish`, runs of a character style that sets it, and runs in paragraphs of a paragraph style that sets it, following `basedOn`. Text hidden by other means (white on white, a 1-point font) is not detected.

### Q14. What exactly is a polyglot?

**Design.** 7.7 "Polyglots": "The whole file is scanned for a second container signature, and a PDF carrying a ZIP or OLE structure after its last %%EOF is refused."

**Reading.** A PDF is refused when an OLE header appears anywhere, or a ZIP, OLE or PDF signature after its last `%%EOF`. A DOCX must start with a ZIP local header at byte 0, its end-of-directory record must end exactly at the file's end, and its first kilobyte (where pdf.js looks for a header) may not hold `%PDF-`. A TXT or MD file that starts with a PDF, ZIP or OLE signature is that container: `unsupported_file_type`. A ZIP signature inside a PDF's own streams is not refused, since compressed data matches four bytes by chance about once per 4 GB scanned.

### Q15. Where does OCR's language data live at run time?

**Design.** 7.7: English and French data "built into the image", never fetched.

**Reading.** From the npm packages `@tesseract.js-data/eng` and `/fra` (the `4.0.0_best_int` LSTM models), installed with this package. tesseract.js 7.0.0 wants both in one folder, and its way of passing data in memory puts the bytes into the language name, so the child links both files into a temporary folder of its own for the call and removes it after. The image needs a writable temporary directory. With no language asked for, both are read.

### Q16. pdf.js 6.5.438 has no `isEvalSupported` option

**Design.** 7.7 "Versions": pdf.js 6.2.108 or later "with `isEvalSupported: false`".

**Reading.** unpdf 3.0.0 bundles pdf.js 6.5.438, which no longer has the option: its font code never calls `eval` or `new Function` (the bundle holds neither). The parser still passes it, harmlessly, and `test/role.test.ts` checks the version and that no older pdf.js copy is in `node_modules`.

### Q17. Which code for a greeting over 5 MB, and for one too long?

**Design.** 10.9: "greetings: WAV or MP3 up to 5 MB". `GreetingErrorCodeSchema` has no `file_too_large`.

**Reading.** Over 5 MB is `parse_limit_exceeded`, answered before a child starts. A length the header states (WAV data size, MP3 Xing, Info or VBRI frame count) past `maxDurationMs` is `parse_limit_exceeded` too, before decoding. Audio that decodes past `maxDurationMs` without saying so is `content_too_large`, and decoding stops there. No frames is `empty_file`.

### Q18. Which MP3 bitrate, and which tags may follow the frames?

**Design.** None given.

**Reading.** lamejs picks its own output rate from the bitrate, so a mono clip is encoded at 32 kbps up to 16 kHz, 48 kbps up to 24 kHz and 64 kbps above, the lowest at which LAME keeps the target rate; the converter checks the first frame's rate and mode. A file read in may end with an ID3v1 or APE tag after its frames; any other trailing bytes are `corrupt_file`.

### Q19. A connection reset after an early answer

**Design.** None.

**Reading.** When the app answers before reading the whole body (400, 429, 503, too large), the connection can't carry another request, and a keep-alive client could lose its next file on it (seen as a flaky test). Those answers carry `Connection: close`; answers after the body is read keep the connection.

### Q20. Which parts of a DOCX are checked and cleaned?

**Design.** 7.7 "XML", "Every file": no DOCTYPE, no external relationship, no hidden Word text.

**Reading.** Exactly the parts mammoth reads, found as mammoth 1.13.1 finds them (`findPartPaths`): the main part is the first existing `officeDocument` target of `_rels/.rels`, else `word/document.xml`; styles, numbering, footnotes, endnotes and comments are the first existing target of their type in the main part's relationships, else `word/<name>.xml`. Headers and footers are the ones the main part's relationships name; a header the content types declare but nothing links is not read. Each of these parts, and the relationships mammoth reads for them, must have an XML part name (`.xml`, `.rels`, `.vml`), so the DOCTYPE and external checks have read it; otherwise the file is `corrupt_file`. mammoth reads only the Relationship elements directly under a relationships part's root, once each `mc:AlternateContent` is replaced by its `mc:Fallback`; a Relationship anywhere else (nested in another element, or inside `mc:AlternateContent`) makes the file `corrupt_file`, so the parser and mammoth read the same list. Hidden styles come from the styles part mammoth uses (Q22). mammoth's embedded style map (`mammoth/style-map` in the file) is turned off. A mammoth upgrade must re-check `findPartPaths` (role.test.ts pins mammoth 1.11.0 or later).

### Q21. How much of an answer does the client read?

**Design.** 7.7 accepts that the parser container may be taken over.

**Reading.** The local clients read answers through a byte cap and cancel the rest: a 200 up to the child's output cap for the request's limits (`maxChars` times 6 plus 1 MB; for a greeting, the longest clip at the target rate as 16-bit base64 plus 1 MB) plus 16 KB, and any other answer up to 4 KB. A larger answer is a lost file (a killed `internal_error`); a `check()` past its cap is VendorError `unavailable`.

### Q22. Which text is hidden, through which levels of formatting?

**Design.** 7.7 "Every file" and contracts Q94: hidden Word text is dropped. Word decides it through several levels: the document defaults, table styles, paragraph styles, character styles, each with `basedOn` chains and a default style per type, and the run's own formatting last.

**Reading** (conservative, from the integrator's review of #88: dropping too much is the safe side). A run that sets `w:vanish` itself, on or off, decides. Otherwise it is dropped when any level hides it: `w:docDefaults` (`w:rPrDefault`); its character style; its paragraph's style; the style of any table it is in. A level that names no style, or a style the styles part doesn't define with exactly that id, takes the default style of its type (`w:default="1"`). Style ids are compared without regard to letter case for hiding, in case Word or LibreOffice match them that way: a run naming `hiddenstyle` is hidden when `HiddenStyle` hides, and so is a style based on `BASE` when `Base` hides. A style hides text when any definition of its id, or of any style it is based on however far up, sets vanish in its run properties (a table style's conditional `w:tblStylePr` included), even where a nearer style turns it off again. So a document that hides text in a base style and shows it in a derived one loses that text; Word would show it. Paragraph-mark formatting (`w:pPr/w:rPr`) and `w:webHidden` don't hide runs.

### Q23. How deep may a DOCX part nest, and how are nested tables read?

**Design.** 7.7 and 16 "Hostile files": deep nesting fails with its code within its limit, and the parser never crashes. No depth is given.

**Reading.** A DOCX XML part whose elements nest deeper than 512 levels (`XML_MAX_DEPTH`) is refused as `parse_limit_exceeded` by a scan that builds no tree (comments, CDATA, processing instructions and quoted attribute values skipped), before any XML parser reads it. Measured on the parser's own child: 100,000 levels of content controls took 470 to 500 MB on Node 24 (330 to 360 MB on Bun) before mammoth gave up with `corrupt_file`, so under a 512 MB cap the outcome depended on garbage collection timing (a flaky watchdog kill on CI); refused, it takes about 120 MB and 0.3 s. Node's stack stops mammoth between about 1,000 and 2,000 levels (Bun's near 10,000), so 512 keeps both runtimes giving the same answer, with room to spare; every shape tried at 505 to 511 levels (content controls, tables, smart tags, hyperlinks, unknown elements) reads in about 0.3 s on both. Ordinary Word documents nest a few dozen levels.

The scan reads well-formed XML only, and a part it can't read is `corrupt_file` (integrator review of #158). Each parser recovers from broken XML its own way: mammoth's xmldom 0.8 ignores an end tag that closes nothing and nests on, reads `<!x` as text and the elements after it, goes on reading markup past an unterminated CDATA, leaves `<a checked />` open in the XHTML namespace, and reads the content of an XHTML `script` or `textarea` as raw text up to the first end tag of that name, even one inside a comment or CDATA. A scan that guessed at those could count fewer levels than mammoth builds, so it accepts only names as XML allows them, quoted attribute values after white space, `/>` together, end tags that close the element open, terminated comments, CDATA and processing instructions (which end at `?>`), and no other `<!` (a DOCTYPE was refused already); elements still open at the end, and any `script` or `textarea` element, are refused too. Word parts are XML 1.0 by the format's own rules, and `script` and `textarea` are not Word elements, so a Word file has none of these. Found in review: end tags hidden in processing instructions (`<w:sdt><?x > </w:sdt> ?>`, well-formed XML that the parser's own xmldom 0.9 accepts) got 50,000 levels past the earlier scan, which counted one, and took 360 to 400 MB on Node 24 before mammoth gave up; refused, about 120 MB and 0.25 s. The scan reads a 34 MB body in 0.1 to 0.2 s, as fast as the earlier one.

mammoth decodes every part as UTF-8. The parts it reads as they are, not rewritten by the parser ([Content_Types].xml, relationships, styles and numbering), must not be UTF-16 (a byte order mark, or a zero byte beside the first `<`), or the checks would read other text than mammoth: `corrupt_file`, as mammoth itself fails on a real UTF-16 part. The main part, notes, headers and footers may be UTF-16: the parser rewrites them as UTF-8 before mammoth reads them.

Tables nested in tables are read once each: a table's own rows and cells become its Markdown, and a table inside a cell is part of that cell's text. Reading every descendant row and cell of every table took cubic time (200 nested tables, a few kilobytes, took 19 s) and repeated the inner text in every outer table.

### Q24. How is a PDF page's text laid out?

**Design.** 7.7 "Text extraction" wants one table row per line. It doesn't say how a row's cells, footnote marks or wrapped labels read.

**Reading.** As the current product reads PDFs (Yuri, 30 December 2026: "use very similar parser that we use in lobby stack"), by the rules in `src/child/layout.ts`: cells split by more than 7 PDF units (more for text over 10 points, whose word spaces are wider) are written with ` | `; a small raised mark is a footnote (`$25,000 [^2]`), where it used to fuse into the amount (`$25,0002`); a row's values stay on its label's first line when the label wraps; a blank line marks a new column or paragraph. The words OCR finds go through the same rules. The rest of the parser stays Voice's own, because it is stricter than the current product's: a child process per file, the ZIP and XML checks, OCR page by page, and Word tables kept as tables.
