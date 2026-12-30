# modules/knowledge/parser

`@devresponse/voice-parser` (W1-PARSE; design 7.7, 12, 16): the parser role, the only code that opens uploaded files, and the `local` clients other roles reach it through. Kind `service`: no database, no storage, no vendor SDK, no secret.

## What it does

| Piece | Where |
| --- | --- |
| The parser role's app: private endpoints, one file per request | `src/app.ts` |
| Each file in a child process: environment of PATH only, the file on stdin, JSON on stdout up to a cap, SIGKILL timer, memory watchdog reading `/proc` | `src/children.ts`, `src/child/main.ts` |
| File checks: the bytes decide the type, polyglots refused | `src/child/sniff.ts` |
| DOCX: yauzl preflight of the directory only, parts found by relationships as mammoth finds them (QUESTIONS.md Q20), XML checks, external relationships refused but web links (Q8), hidden text dropped through every style level (Q22), mammoth and turndown, headers and footers | `src/child/zip.ts`, `src/child/docx.ts` |
| PDF: unpdf (pdf.js 6.5) text, laid out a line per text line with a table row's cells apart (QUESTIONS.md Q24); pdf-inspector flags pages for OCR | `src/child/pdf.ts`, `src/child/layout.ts` |
| OCR of flagged pages: pdf.js renders on `@napi-rs/canvas`, tesseract.js reads English and French data installed with the package | `src/child/ocr.ts` |
| Normalization: NFKC, no zero-width or bidirectional controls | `src/child/normalize.ts` |
| Greetings: WAV (PCM, float, extensible) and MP3 read from the bytes, mixed to mono, resampled (Lanczos-8), written as 16-bit WAV or MP3 (lamejs); MP3 decoded with mpg123-decoder (WebAssembly) | `src/child/audio.ts` |
| The `local` DocumentExtractor and GreetingConverter; answers read through a byte cap (QUESTIONS.md Q21) | `src/client.ts` |
| Its setting, `PARSER_URL` (edge and runner, optional) | `src/env.ts` |

Every number the design gives comes from `PARSER_LIMITS`, `DOCX_PREFLIGHT_LIMITS` and `UPLOAD_LIMITS` in the contracts; the parser's own choices are in `src/limits.ts`, each recorded in [QUESTIONS.md](QUESTIONS.md).

## Private endpoints

Served by the `parser` role only, over the private network. Not part of `/v1/openapi.json` (briefs QUESTIONS.md Q16), so the app is `src/app.ts`, not `routes.ts`.

| Route | Request | Answer |
| --- | --- | --- |
| `GET /check` | | 200 `{ "ok": true }`; 503 while draining |
| `POST /extract` | Body: the file (`application/octet-stream`, at most 25 MB). Header `x-voice-parse`: `{ "type": "pdf"\|"docx"\|"txt"\|"md", "langs": ["en","fr"], "limits": ParseLimits }` | 200: an `Extraction` (contracts `ExtractionSchema`, camelCase); 400: parameters refused; 429: too many files waiting; 503: draining |
| `POST /ocr` | Body: the PDF. Header: `{ "pages": [2, 5], "langs": [...], "limits": ParseLimits }` | As `/extract`; 400 also for a page past the document's end |
| `POST /greetings` | Body: the WAV or MP3 (at most 5 MB). Header: `{ "type": "wav"\|"mp3", "target": FixtureFormat, "limits": GreetingLimits }` | 200: a `GreetingConversion`, its clip in base64 (`WireGreetingSchema`); 400, 429, 503 as `/extract` |

A child's end becomes an `Extraction` as contracts Q16 says: the timer is a killed `processing_timeout`, the watchdog a killed `internal_error`, a crash a killed `internal_error` (QUESTIONS.md Q9), the output cap `content_too_large`. Greetings map the same way (`GreetingConversionSchema`). A greeting over 5 MB is `parse_limit_exceeded` (QUESTIONS.md Q17), a document over 25 MB `file_too_large`.

An answer sent before the whole body was read (400, 429, 503, too large) carries `Connection: close`, so a client never sends its next file on a connection the server has abandoned (QUESTIONS.md Q19).

## Wiring (the integrator, `apps/server`)

```ts
import {
  createLocalDocumentExtractor,
  createLocalGreetingConverter,
  createParserApp,
  parserClientSettingsFromEnv,
} from '@devresponse/voice-parser';

// ROLE=parser: serve the parser's app; on SIGTERM drain before closing the server.
const parser = createParserApp({ logger });
const server = await startServer({ role, port, fetch: parser.app.fetch });
process.on('SIGTERM', async () => { await parser.drain(); await server.close(); });

// edge and runner: the `document.extraction` adapter `local`.
const extractor = createLocalDocumentExtractor(parserClientSettingsFromEnv());
// edge and runner: the greeting converter W1-API's greetings.convert job reaches as domain key `greetings`.
const greetings = createLocalGreetingConverter(parserClientSettingsFromEnv());
```

- The parser role's server needs no request timeout shorter than a document's (60 s) plus the OCR of its pages; `apps/server` sets `server.timeout = 0` already.
- `/healthz` stays the server's; the clients' `check()` calls `/check`.
- Railway: `PARSER_URL` on the edge and the runner (the parser's private address, `http://<service>.railway.internal:<port>`); the parser gets no other variable. Its container memory limit is the backstop: at least two children at `PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES` plus the parent.
- The image: two native modules, `@napi-rs/canvas` and `@firecrawl/pdf-inspector`, load from their `linux-x64-gnu` packages on Bun and Node 24; tesseract.js needs a writable temporary directory (QUESTIONS.md Q15). Its blocked postinstall only prints an Open Collective message.

## Running children safely

- `spawn(process.execPath, [entry])` from `node:child_process`, so the child runs on the parent's runtime; plain pipes, no IPC.
- **Bun loads a `.env` file from the working directory into a child's environment by itself**, even when `env` is given. A Bun child gets `--no-env-file`, and every child runs in `src/child/`, which holds none. `test/env.test.ts` checks that a child sees only `PATH`.
- The file goes on stdin in a frame (a 4-byte length, the job as JSON, the bytes); one JSON answer comes back on stdout (`src/protocol.ts`).

## Tests

All run on Bun and Node 24, each file in a real child.

- `test/extractor-contract.test.ts`: `documentExtractorContract` against the client talking to the app over loopback (`test/harness.ts`). The driver's kills are real: `killNext('timer')` and `('watchdog')` give the next file a test child that hangs (`test/children/hang.ts`) or eats memory (`hog.ts`) through `createParserApp`'s test-only `childOverride`, with a short timer or a low cap; `('container')` makes the server drop the connection once it has the file.
- `test/hostile.test.ts`: the hostile-file corpus (16): ZIP bombs by ratio, total, overlap and count; billion laughs, XXE and a UTF-16 DOCTYPE; external relationships; macro-enabled, OLE, encrypted Word and encrypted PDF; polyglots; page counts; poster pages; deep nesting (DOCX past 512 levels refused before parsing, also when end tags hide in processing instructions or close nothing, and UTF-16 parts mammoth would read as UTF-8; nested tables read in linear time); a hang, a memory hog and the output cap. Each fails with its code within its limit, and the parser then reads the next file.
- `test/xml-depth.test.ts`: the DOCX shape check counts what an XML parser would, and refuses XML that parsers recover from each their own way.
- `test/client.test.ts`: the clients' answer caps, with a fake fetch.
- `test/greeting-contract.test.ts`: `greetingConverterContract` the same way, kills included.
- `test/hostile.test.ts` (greetings): a stated length past the limit (WAV header, MP3 Xing), audio longer than the limit, a type mismatch, truncated frames, over 5 MB, and a hang.
- `test/extraction.test.ts`: the English and French corpus (16 "Extraction quality").
- `test/env.test.ts`, `test/role.test.ts`: no secret in the parser, 400s, draining, versions.

Every file is built by code at test time (`test/fixtures/`); none is real malware or a customer's.
