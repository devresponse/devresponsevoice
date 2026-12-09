# Runbook: parser

The parser (`ROLE=parser`) opens every uploaded document and greeting, each in a child process with a time, memory and output limit (design 7.7). It holds no secret and reaches nothing; a crash or a compromise lands where there is nothing to steal.

## "The parser keeps getting killed" (13.4)

The log has `parser child killed` with `end` and `code`:

- `end: timer`, `code: processing_timeout`: a file ran past its time (60 s for text; the OCR call's own limit). One file at a time is normal for a crafted or huge file. Many files: the parser is short of CPU; add a copy (12 "Parser") or check the OCR queue's concurrency.
- `end: watchdog`, `code: internal_error`: a child passed its memory cap. A decompression bomb looks like this. Many different files: raise `memoryMb` the callers pass, up to 1 GB (`PARSER_LIMITS.CHILD_MEMORY_MAX_BYTES`), and the container's memory with it.
- `end: crashed`: a child died by itself (a native module crashed). Treated as a kill (QUESTIONS.md Q9).

A document killed twice fails as `parse_limit_exceeded` and is never retried (W1-KNOW counts kills), so a bomb can't crash-loop the service. The owner can try a different copy of the file.

## Callers get VendorError `unavailable`

- `PARSER_URL` is unset on the edge or runner: every call and `check()` fail at once. Set it to the parser's private address.
- The parser is deploying: it answers 503 while it finishes the file in hand, then restarts. Jobs retry.
- The parser's container died: Railway restarts it. A file it held comes back as a killed `internal_error`, counted like any kill.

## Callers get VendorError `rate_limited`

More than 8 files are waiting for the two children (QUESTIONS.md Q6). Lower the OCR queue's concurrency, or add a parser copy.

## A user says their document was refused

The document's error code says why (7.7 "Errors"):

- `unsupported_file_type`: the bytes are another type than declared (a `.doc` renamed `.docx`), a macro-enabled document, or a DOCX with an external link of another kind than a web link: an external image, object, subdocument or template (QUESTIONS.md Q8). Ask for a plain PDF or DOCX.
- `encrypted_file`: password-protected. Ask for an unlocked copy; passwords are never stored.
- `corrupt_file`: the file can't be read as its type, holds a DOCTYPE, has a Word part that is not well-formed XML (QUESTIONS.md Q23), or its relationships are not where Word writes them (QUESTIONS.md Q20). Re-save it from its application.
- `parse_limit_exceeded`: too many pages, a ZIP bomb's shape, Word XML nested more than 512 levels deep (QUESTIONS.md Q23), a page too large to OCR, or killed twice.
- `content_too_large`: more text than the per-document cap.
- `no_extractable_text`: nothing to read. A scan becomes readable through OCR; an empty file has nothing.

## A user says their greeting was refused

- `unsupported_file_type`: not a WAV or MP3 by its bytes (an M4A or OGG renamed), or a WAV encoding other than PCM or float.
- `corrupt_file`: a broken header or truncated frames. Re-export it from the recording app.
- `parse_limit_exceeded`: over 5 MB, or its header states a length past the longest greeting allowed.
- `content_too_large`: the audio itself is longer than allowed. Ask for a shorter recording.
- `empty_file`: no audio frames.

## A page's text is wrong or missing

Admins can read the extracted text on the knowledge screen. Text Word hides is dropped, through any style, the document defaults or a table style, even where a nearer style shows it again (QUESTIONS.md Q22): text an owner sees in Word but not in the extract was hidden at some level; removing the hidden formatting and uploading again brings it back. A scanned page with a low OCR confidence carries a warning on the document. Real files that read badly join the labelled question set (7.6), which decides whether a managed parser is needed (7.7).
