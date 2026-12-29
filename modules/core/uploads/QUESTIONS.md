# Questions: uploads (W1-UPL)

What the design and the contracts left open while building `modules/core/uploads`, with the reading taken (AGENTS.md rule 9). The most conservative reading was chosen each time; the integrator or Yuri can overrule any of them.

### Q1. Does `/complete` refuse a pending upload past its `expiresAt`? (contracts Q181, left to W1-UPL)

**Reading.** Yes, with 409 conflict ("has expired; start a new upload"), changing nothing. `attach` would refuse it anyway, so taking the file in would only make the user find out later. The cleanup deletes the row and its objects on its next run.

### Q2. What does the API show as `size_bytes` before `/complete`?

**Design.** The catalog's `Upload` says `content_type` is "declared at creation; the checked type once ready", and gives `size_bytes` without saying. SCHEMA.md keeps `declared_type` but no declared size.

**Reading.** The same as the type: the declared size until `/complete` reads the real one. The table adds a column, `declared_size_bytes`, which the API alone reads. For F2: add it to SCHEMA.md's `uploads`.

### Q3. Which object store holds an upload, across a failover?

**Design.** 7.1: new writes go to the active store; reads try both. 10.9 step 4 copies within storage. `BlobStore.copy` copies within one store. The signed PUT URL is a store's own.

**Reading.** The store that signed the PUT URL holds the upload: the table records it (`storage_id`, another column beyond SCHEMA.md). `/complete` reads, copies and deletes there, through `adapter('storage', id)`, so a failover between the PUT and `/complete` doesn't lose the file. The final copy stays in that store, where 7.1's "reads try both" and deletion step 4 ("in R2 and S3") find it. The cleanup deletes from that store only: asking a store that isn't configured would only fail. For F2: add `storage_id` to SCHEMA.md.

### Q4. Which content types does `POST /v1/uploads` take?

**Design.** 10.9 step 2 names the types (PDF, DOCX, TXT, MD; WAV, MP3), not their content types.

**Reading.** `application/pdf`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, `text/plain`, `text/markdown`, `audio/wav`, `audio/mpeg`, and the other names browsers give the same files: `text/x-markdown`, `audio/x-wav`, `audio/wave`, `audio/vnd.wave`, `audio/mp3`. Case and parameters are ignored (`text/plain; charset=utf-8`), and the bare type is what the PUT URL fixes and `put_headers` gives. Nothing else, so `application/msword` and macro-enabled types are refused at once. The final copy is stored with the canonical type of the checked type (`audio/wav`, not `audio/x-wav`).

### Q5. Is the file name's extension checked?

**Design.** 7.7 "File checks": "The declared extension and the type read from the bytes must match."

**Reading.** At `POST /v1/uploads`: when the name's extension names a type Voice takes (`.pdf`, `.docx`, `.txt`, `.text`, `.md`, `.markdown`, `.wav`, `.wave`, `.mp3`) and that type isn't the declared one, the upload is refused with 422. TXT and MD agree with each other, since their bytes can't tell them apart. A name with no extension, or one Voice doesn't know (`.doc`, `.final`), says nothing: the bytes decide at `/complete`, so a `.doc` declared as DOCX is refused there as an OLE file.

### Q6. What do "the first bytes" accept for each type?

**Design.** 10.9 step 4 and 7.7: the bytes decide the type; opening the file is the parser's.

**Reading.** The first 4 KB, with each signature read at byte 0 only: `%PDF-` for PDF; a ZIP local header (`PK\x03\x04`) for DOCX, whose parts the parser checks; `RIFF…WAVE` for WAV; an ID3 tag or an MPEG layer III frame header for MP3; and for TXT and MD, valid UTF-8 (a BOM allowed) with no NUL and no control character but tab, line feed, form feed and carriage return. A character cut at the 4 KB boundary is allowed. An OLE file is never accepted. Text in UTF-16 or a legacy encoding is refused: the parser reads UTF-8. A text file that begins with another type's signature (such as `%PDF-`) is refused as that type.

### Q7. How does `/complete` stay safe against a second `/complete` and the cleanup?

**Design.** 10.9 step 4 lists the steps; nothing orders two completes of one upload, or a complete and the cleanup.

**Reading.** One transaction holds the upload's row lock (`SELECT … FOR UPDATE`) from the first read to the update, across the store calls. A second `/complete` waits and then answers the ready upload; the cleanup's `DELETE` waits and then sees the outcome. The order inside: refuse by the staging object's real size without copying; copy to the final key; check the copy (size, then first bytes); delete the staging object; mark ready. On a failed check the copy is deleted before the row is marked rejected; if that delete fails the transaction rolls back and the upload stays pending. A failed staging delete is only logged: the object is no longer live and the R2 lifecycle rule takes it. The transaction lasts as long as a copy of at most 25 MB inside one store.

### Q8. What does `/complete` answer when it refuses a file?

**Design.** The catalog's `completeUpload` answers 200 with "the upload, ready or rejected"; its description says it "refuses an empty or oversized file or one whose bytes don't match its type". `Upload` has no field for the reason.

**Reading.** The upload is marked rejected and that commits; the answer is 422 problem+json (`invalid_input`) saying what was wrong (empty, too large, type mismatch) and to start a new upload, never with the file name. Completing it again answers 409. A ready or attached upload is answered 200 as it is, so a retry after a lost answer succeeds. So 200 is only ever "ready". For the integrator: if the 200 "rejected" answer is wanted instead, `Upload` needs a `rejection_reason` field (an additive change request), or the UI can't tell the user why.

### Q9. Must the real size equal the declared size?

**Reading.** No: `/complete` refuses only an empty file or one over the kind's limit, as 10.9 step 4 says. The declared size is checked against the limit at `POST /v1/uploads` only. The API shows the real size once ready (Q2).

### Q10. How often does the cleanup run, and how much at once?

**Reading.** `uploads.cleanup` every 15 minutes (UTC cron `*/15 * * * *`, policy `exclusive`), so an upload goes at most 15 minutes after its 24 hours. It deletes up to 500 rows per statement and commits each batch before deleting that batch's objects, until a batch comes back short. It runs as the platform (`withPlatform`), since it spans organizations; its job data is empty.

### Q11. Who answers `not_allowed` for the kind's permission at `/complete`?

**Design.** The catalog lists `UPLOAD_KIND_PERMISSIONS` as the extra permission of both routes. `/complete` takes only an ID, so the kind is in the row.

**Reading.** `/complete` reads the row, then checks the kind's permission with `extraPermissionAllowed` and refuses with 403 `not_allowed`. Another organization's upload is a 404 before that, so nothing leaks between organizations.

### Q12. What does the organization purge get? (contracts Q192)

**Reading.** No method on `UploadService`, as Q192 decided. `Uploads.purge(tx)` deletes every upload row of the organization, in every status, in the purge's transaction, and answers the count and each upload's store, staging key and folder, for the purge to delete after its commit. The purge's owner (the integrator, with W1-API) wires it through `uploadsOf(services)`.
