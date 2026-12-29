# W1-PARSE: Parser service

Wave 1, third batch. Ready: Wave 0 is merged and Check 0 passed; the server already starts the `parser` role, which serves only `/healthz` until this package arrives. Card: design section 20.5.

```text
You are building work package W1-PARSE "Parser service" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-parse-<slug>, from main, one per pull request.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-PARSE reads" in docs/briefs/W1-PARSE.md; and
design sections 4.5, 7.7 (Text extraction, Parser service, File checks) and 12, and the hostile
files and extraction quality rows of 16, in docs/design/devresponse-voice-design.md. Read nothing
else of the design unless a question forces you to.
You own: modules/knowledge/parser/. Write nowhere else. Need a contract change? Open a contract change request.
Build: the parser role: a private endpoint taking one file; type checks from the bytes; the ZIP and
XML preflight; PDF text with unpdf and scanned-page detection with pdf-inspector; DOCX with mammoth
and turndown, plus headers and footers; OCR of flagged pages with tesseract.js; text normalization;
each file in a child process (node:child_process) with an empty environment, a SIGKILL timer, a
memory watchdog and an output cap; the local DocumentExtractor; greeting audio conversion. Your
DocumentExtractor passes documentExtractorContract and your GreetingConverter passes
greetingConverterContract, on Bun and Node 24.
Done when: the hostile-file corpus fails cleanly within its limits on Bun and Node 24; the
extraction corpus passes; the parser's environment holds no secret; plus the definition of done in
AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/knowledge/parser/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-PARSE reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/vendors/document-extractor.ts`; `documentExtractorContract` in `src/suites/document-extractor.ts`, with `src/suites/instance.ts`; `src/fakes/document-extractor.ts` and the suite's run in `test/supporting.test.ts` | The `local` `DocumentExtractor` you build: `ParseLimits`, `Extraction`, `ExtractedPage`, the kill rule, and the schemas the caller checks your answers with (Q16) |
| `src/vendors/greeting-converter.ts`; `greetingConverterContract` in `src/suites/greeting-converter.ts`; `src/fakes/greeting-converter.ts` and `test/greeting-converter.test.ts`; `FixtureFormat` in `src/vendors/voice-engine.ts` | The `GreetingConverter` you build, and the clip formats engines play |
| `DocErrorCodeSchema`, `isRetryableDocError` and the document statuses in `src/documents.ts`; `DocumentLang` in `src/common.ts`; `VendorError` in `src/vendors/errors.ts` | The error codes you return, and the one case a `VendorError` is thrown |
| `PARSER_LIMITS`, `DOCX_PREFLIGHT_LIMITS` and `UPLOAD_LIMITS` in `src/constants.ts` | Every number the parser uses. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q1, Q16, Q94 to Q97, Q182 and Q201 | Extraction's dependency (Q1), how your answers are checked and what a kill is (Q16), normalization, hidden Word text and headers (Q94), your error codes (Q95), refused limits (Q96), OCR and warnings (Q97), and greeting clips (Q182, Q201) |

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `wp/w1-parse-<slug>` (AGENTS.md rule 8). A suggested order: the child-process runner with its limits, the endpoint and the `local` clients; then text files and PDF text with the file checks; then DOCX with the preflight; then OCR; then greetings. W1-KNOW is built in the same batch against `FakeDocumentExtractor`, and W1-API's greeting job against `FakeGreetingConverter`, so neither waits for you; your clients replace the fakes when the integrator wires them.
- **The folder doesn't exist yet.** `modules/knowledge/parser/` is `@devresponse/voice-parser`, of kind `service` (`workspace-layout.json`): it may import the contracts, `packages/core` and the test API, and nothing with a database, storage or vendor SDK. Parsing libraries are fine, at exact versions, and a version published less than 24 hours ago is refused (`bunfig.toml`). The design pins pdf.js 6.2.108 or later with `isEvalSupported: false`, with no older copy anywhere in `node_modules` (add a test that checks), and mammoth 1.11.0 or later.
- **What you export, and who wires it.** Two things, which the integrator wires in `apps/server` (it already starts the `parser` role, with `/healthz` only):
  - the parser role's app, a factory returning a Hono app with your private endpoints (one file per request), which the server serves in the `parser` role only. Declare its routes with `@hono/zod-openapi` in your own app, so they are typed and documented in your README; they never join the edge's `/v1/openapi.json`, since the edge never routes them (10.8 lists what the edge routes; briefs QUESTIONS.md Q16);
  - the `local` `DocumentExtractor` and `GreetingConverter`, clients that call those endpoints over the private network. The integrator registers the extractor as the `document.extraction` adapter `local` and the converter as the domain key `greetings`. Their wire format is yours, since you own both ends: JSON in camelCase, checked with `ExtractionSchema` and `GreetingConversionSchema` on the client's side (Q16).
- **Settings.** The clients need the parser's private URL: declare it in your `src/env.ts` for the `edge` and `runner` roles, optional, so a role without it answers `check()` and every call with a `VendorError` of kind `unavailable`. The `parser` role declares nothing secret, and the server asks it only for what it declares (`apps/server/src/main.ts`). A test shows that the role's declared variables hold no secret and that a child's environment holds only `PATH`.
- **Each file in a child** (7.7 "Parser service"). Start it with `node:child_process`, never `Bun.spawn`, running `process.execPath` on your child's entry file, so it runs on the same runtime as the parent: the file on stdin, JSON on stdout up to a byte cap, plain pipes and no IPC channel. A timer kills it with `SIGKILL` after `PARSER_LIMITS.DOCUMENT_TIMEOUT_MS`, and a watchdog that reads its memory from `/proc` kills it past the cap (`PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES`; CI runs Linux). One or two files at a time (`PARSER_LIMITS.FILES_AT_ONCE_MAX`). On `SIGTERM` the role takes no new file and finishes the one in hand. A kill is reported as Q16 says, and W1-KNOW counts kills (`PARSER_LIMITS.KILLS_BEFORE_FAILURE`).
- **File checks** (7.7 "File checks"). The bytes decide the type and the declared type must agree; polyglots are refused; the DOCX preflight reads only the archive's directory (`DOCX_PREFLIGHT_LIMITS`) and extracts nothing to disk; a part with `<!DOCTYPE` or an external relationship other than a hyperlink is refused (web links allowed by Yuri on 9 December, `modules/knowledge/parser/QUESTIONS.md` Q8); OLE, macro-enabled and password-protected files are refused (`encrypted_file` for a locked PDF).
- **OCR** (7.7 "Scanned PDF pages"). pdf-inspector checks every page, not its sample; flagged pages go back in the `Extraction` for W1-KNOW's OCR queue, which calls `ocr`. Rendering a page needs a canvas: any native module must load on Bun and on Node 24 and in both images (`bun run smoke`, and the image check in AGENTS.md's toolchain table). tesseract.js reads English and French data installed with your package and never fetched at run time; if the image needs a change for it, ask the integrator, who owns the `Dockerfile`. The per-page OCR timeout has no number yet (`PARSER_LIMITS` header): record the one you choose.
- **Normalization** (Q94): NFKC, zero-width and bidirectional control characters removed, hidden Word text dropped, and each page's source (the text layer, or OCR with a confidence) recorded, with a warning for low confidence (Q97).
- **Greetings** (7.7 "Greetings"; 10.9 step 5). Convert a WAV or MP3 to the `FixtureFormat` asked for, in a child with the same limits; bytes that don't match the checked type fail as `unsupported_file_type` (`GreetingConverter.convert`'s JSDoc). Audio libraries follow the same rules as the parsing ones.
- **The corpora.** The hostile-file corpus (ZIP bombs, polyglots, entity expansion, external relationships, OLE and macro files, encrypted PDFs, oversized images, deep nesting) and the extraction corpus (PDF with text, scanned pages, DOCX with tables, headers and footers, TXT and MD, in English and French) are built by code at test time where they can be, and kept small where they can't. Never commit real malware or customer files.
- **Tests on both runtimes.** Every test runs on Bun and Node 24, the child process included. The contract suites run against your clients talking to your app in the same test process.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch.
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Keep the parser's URL optional, as above.
