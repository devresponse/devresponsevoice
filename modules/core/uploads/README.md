# modules/core/uploads

`@devresponse/voice-uploads` (W1-UPL; design 10.9 "Signed uploads", 10.4 "Uploads", 7.7 "File checks", 12): signed uploads. A file goes from the browser straight to object storage; `POST /v1/uploads` makes the row and signs a PUT URL, `POST /v1/uploads/{id}/complete` checks the file and moves it where no signed URL can write, and a job deletes what was never finished or never attached after 24 hours. Other domains take an upload through the contracts' `UploadService` (`get`, `attach`, `release`, `liveKeys`).

| File | What |
| --- | --- |
| `src/service.ts` | `Uploads`: the contracts' `UploadService`, plus `create`, `complete`, `cleanupExpired` and `purge` |
| `src/sniff.ts` | The first-bytes check: the signature at byte 0, never a parse |
| `src/types.ts` | Each kind's types, their content types, the size limits and the file name's extension check |
| `src/routes.ts` | `POST /v1/uploads` and `POST /v1/uploads/{id}/complete` |
| `src/jobs.ts` | `uploads.cleanup`, every 15 minutes |
| `src/factories.ts` | `createUploadService`, which the server wires as `uploads` |
| `migrations/` | The `uploads` table, with forced row-level security |

## Rules it keeps

- **Types and sizes** (10.9 step 2): documents are PDF, DOCX, TXT or MD up to 25 MB, greetings WAV or MP3 up to 5 MB (`UPLOAD_LIMITS`). `POST /v1/uploads` refuses another type, a declared size over the limit, and a file name whose extension names another type (QUESTIONS.md Q4, Q5). The kind needs its own permission: `voice.knowledge.manage` for documents, `voice.agents.manage` for greetings.
- **The PUT URL** writes one staging key, `staging/{org}/{upload}`, for 10 minutes, with the declared content type fixed. It is signed by the active store, which the row records (Q3).
- **`/complete`** holds the upload's row lock, reads the staging object's real size, copies it to `orgs/{org}/files/{upload}/original` with the type's content type and `Content-Disposition: attachment`, then checks that copy: its real size and its first 4 KB. The signed URL still works until it expires, so checking the copy, not the staging object, is what keeps a later write from reaching the checked file (section 16). It then deletes the staging object and marks the upload ready, or deletes the copy and marks it rejected (422, saying why). A pending upload past its 24 hours, or one whose file hasn't arrived, is refused with 409 (Q1, Q8).
- **File checks** are type checks only (7.7): `%PDF-`, a ZIP for DOCX, RIFF/WAVE, ID3 or an MPEG layer III frame, and UTF-8 text for TXT and MD. OLE files are refused. Opening the file is the parser's alone (AGENTS.md, "Untrusted files").
- **The file name** is the user's words: it stays in the row and the API's answers, never in a log line, an object key, an error message or an event (contracts Q183).
- **Rows before objects** (contracts Q179): `release` deletes the row in its caller's transaction and never an object. The cleanup deletes expired, unattached rows in one statement that waits for an attach in progress and skips an upload whose attach commits, commits, then deletes the staging and final objects. A failed object delete leaves an orphan for the drift job or the R2 lifecycle rule on `staging/`.

## Wiring (apps/server)

This package implements the `Services` key `uploads` (AGENTS.md "Services"). Its routes and job read it with `uploadsOf(services)`; W1-KNOW and W1-API read it with `domain(services, 'uploads')`.

```ts
import { createUploadService } from '@devresponse/voice-uploads';

domains.uploads = createUploadService({ db, adapters, logger, now }); // Services.db, .adapters, .logger, .now
```

It needs the `storage` binding (W1-SUPB's R2 and S3 adapters) and reads no environment variable of its own, so `apps/server/check-env.json` needs nothing. The routes answer 500 while `uploads` isn't wired, or is wired to something other than `createUploadService`'s service.

For the organization purge (contracts Q192), `uploadsOf(services).purge(tx)` deletes every upload row of the organization in its transaction and answers each upload's store, staging key and folder, for the purge to delete after its commit.

## Testing

`bun test modules/core/uploads` and `node toolchain/testing/src/run-node.ts modules/core/uploads`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). `test/service.test.ts` runs the contracts' `uploadServiceContract` with every optional feature, and the isolation test; `test/api.test.ts` runs the routes through the API kit with the browser's PUT through the fake store's signed URL; `test/cleanup.test.ts` covers the cleanup's order against an attach in progress.
