# Runbook: uploads

## A user says their file was refused

`/complete` answered 422 and the log has `upload rejected` with the upload ID and a `reason`:

- `empty`: the PUT sent no bytes. Ask them to upload again.
- `too_large`: the file is over 25 MB (documents) or 5 MB (greetings), whatever was declared.
- `type_mismatch`: the first bytes don't show the declared type, such as a `.doc` (an OLE file), a scan saved as an image, or text that isn't UTF-8. Ask them to save it as PDF, DOCX, TXT, MD, WAV or MP3.

A rejected upload can't be completed again: the user starts a new one. The log never holds the file name.

## `/complete` answers 409

- "No file has arrived": the browser's PUT didn't reach storage, often because its 10-minute URL expired. Start a new upload.
- "has expired": 24 hours passed since the upload started. Start a new upload.
- "was refused": see above.

## `/complete` answers 5xx

The store failed (copy, head, get or delete of the copy). The upload stays pending and the client can complete it again within its 24 hours. Check the storage breaker and binding (`drv ops failover`, design 7.3). An upload completes in the store that signed its URL, even after a failover (QUESTIONS.md Q3).

## `upload object not deleted; left for the cleanup`

A staging or final object delete failed. Nothing to do: the row is already gone or the object is no longer live, so the drift job (final keys, `orgs/{org}/files/`) or the R2 lifecycle rule (`staging/`, W1-INFRA) takes it.

## `expired uploads deleted` with `failed_objects`

The 15-minute cleanup (`uploads.cleanup`) deleted rows whose objects it couldn't delete. Same as above: orphans for the drift job and the lifecycle rule. If the count keeps growing, check the store's health. To run it at once, retry the job by ID (`POST /v1/ops/jobs/{id}/retry`), or wait 15 minutes.

## Uploads pile up

`SELECT count(*) FROM uploads WHERE status <> 'attached' AND expires_at <= now()` (as the platform role) should be near zero. If not, the runner isn't working `uploads.cleanup`: check the queue's age on the jobs metrics and the runner's log.
