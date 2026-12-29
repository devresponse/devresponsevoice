# W1-UPL: Uploads

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-UPL "Uploads" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-upl-uploads, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-UPL reads" in docs/briefs/W1-UPL.md; and
design sections 7.7 (file checks), 10.9 ("Signed uploads") and 12, and the "Uploads" row of 16, in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: modules/core/uploads/. Write nowhere else. Need a contract change? Open a contract change request.
Build: POST /v1/uploads; …/complete with the real size and first-bytes check and the copy to the
final key; cleanup of unfinished and never-attached uploads. Your UploadService (get, attach,
release, liveKeys) passes uploadServiceContract, on Bun and Node 24.
Done when: the upload tests in section 16 pass, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/core/uploads/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-UPL reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/domains/uploads.ts` | `UploadService` (get, attach, release, liveKeys), `UploadRecord`, the key helpers `uploadStagingKey`, `uploadFolder` and `uploadFinalKey`, and the order the cleanup must follow: rows before objects (Q179) |
| `uploadServiceContract` in `src/suites/uploads.ts`, with `src/suites/instance.ts` | The suite you pass (Q177), its driver, which seeds uploads as your routes leave them, and its features `clock`, `stored-rows` and `storage` (Q189) |
| `src/fakes/uploads.ts` and `test/uploads.test.ts` | `FakeUploadService` passing the suite, and a driver to copy from |
| `src/vendors/blob-store.ts`; `src/fakes/blob-store.ts`; `FakeAdapterLookup` in `src/fakes/adapter-lookup.ts` | The storage you reach through the adapter lookup (`storage`), and its fakes for your tests |
| `UPLOAD_LIMITS` in `src/constants.ts` | The size limits, the signed URLs' lifetimes and the 24 hours. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q10, Q88, Q89 and Q176 to Q192 | Content types and `copy` (Q10, Q88), signed URL lifetimes (Q89), and the uploads readings: the interface (Q177), deletion (Q178), the cleanup's order (Q179), expiry (Q180, Q181), live keys (Q182), the file name (Q183), the type and size (Q184), refusals (Q185, Q188), the key helpers (Q187), time and features (Q189), transactions (Q190), no foreign keys (Q191) and the organization purge (Q192) |

## Notes for this repository as it is today

- **The folder doesn't exist yet.** `modules/core/uploads/` is `@devresponse/voice-uploads`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources. Every query runs inside `withOrg` or `withPlatform`.
- **The table is yours.** `uploads` is listed in `packages/db/SCHEMA.md` with W1-UPL as its owner; your own migration creates it with `voice_org_table(...)`, with the `file_name` column Q183 adds. Nothing has a foreign key to it (Q191: `agents.greeting_upload_id` and `kb_docs.upload_id` are plain IDs). CI refuses a migration that sorts before or with the latest one on `main` (AGENTS.md rule 5).
- **Routes.** `createUpload` and `completeUpload` are declared in `packages/api-kit/src/catalog/v1/files.ts`. Pass the catalog's own route objects to `createRouter` in your `src/routes.ts`. The routes run on the edge.
- **Storage.** Reach it through the adapter lookup (`adapterFor('storage')`), never a named store: W1-SUPB builds the R2 and S3 adapters this wave. `signPut` fixes the declared content type, for `UPLOAD_LIMITS.SIGNED_PUT_TTL_SECONDS` (10.9 step 2). Use `FakeBlobStore` and `FakeAdapterLookup` in tests.
- **`/complete`.** It reads the real size (`head`) and the first bytes (`get` with a small `maxBytes`), and refuses an empty or oversized file, or bytes that don't match the declared type; then it copies to the final key with the checked type and `Content-Disposition: attachment` (`copy`; Q88), deletes the staging object and marks the upload ready (10.9 step 4). The signed PUT URL still works until it expires, so make sure no write through it can reach the checked file (section 16): for example, check the copy you keep rather than the staging object, and delete the copy if it fails. Record the order you chose. Whether `/complete` refuses a pending upload past its `expiresAt` is yours to decide (Q181): refusing it with a conflict tells the user at once.
- **File checks.** The first bytes must match the declared type: PDF, DOCX, TXT and MD for documents, WAV and MP3 for greetings (10.9 step 2). This is a type check only. Opening the file is the parser's alone (AGENTS.md, "Untrusted files"; 7.7), so never parse a document or decode audio here.
- **The file name** is the user's own words. It never goes in an event, a log line, an object key, a problem+json message or a deletion record, and it goes with the row (Q183).
- **The cleanup.** A job in `src/jobs.ts` (`defineJob` from `packages/jobs`, whose README shows schedules; job data carries IDs only). It deletes an expired upload's row under a condition that excludes attached uploads, commits, and only then deletes its objects, so an attach that commits always keeps its row and its file (the domain file's header; Q179). Your own test covers this order. An R2 lifecycle rule on the staging prefix is the backstop, which W1-INFRA sets.
- **Who calls you.** W1-KNOW attaches documents and W1-API attaches greetings, each in its own transaction, and both release in the transaction that lets the upload go (Q178). W1-KNOW's drift job reads `liveKeys` (Q182). The organization purge is the integrator's, with W1-API (Q192): export what it needs to delete an organization's rows.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"). Section 16's list, one test each: a wrong type, an oversized file, an expired URL, completing another organization's upload, unfinished and never-attached uploads cleaned up, bytes that don't match the declared type, and a write through the upload URL after completion that never reaches the checked file. Add the two-organization isolation test AGENTS.md asks for.
- **Services.** Your routes read the database, the adapter lookup, the clock and the logger from `services(c)`, and your jobs from `jobServices(job)`; another package's service comes from `domain(services, key)` (packages/api-kit README, "Reaching the database and other services"). Never open a database pool, a connection or an adapter lookup, and keep no module-level configuration. Export a factory for your `UploadService` (the domain key `uploads`), which the integrator wires for W1-KNOW and W1-API. Tests build a `Services` object from the fakes, with `FakeNotifications` from `@devresponse/voice-db`.
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build a made-up key, token or signing secret at run time from short parts, and never commit a vendor's published test-vector secret (the first batch lost a pull request to one).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. Prefer optional settings, with a call that fails `auth` naming the missing one; if one must be required, give its placeholder in your README and pull request, and tell the integrator.
