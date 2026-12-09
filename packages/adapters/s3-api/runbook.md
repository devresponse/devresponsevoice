# Runbook: packages/adapters/s3-api

This package is the S3 API client inside the R2 and S3 stores. It has no settings, no routes and no jobs, and it never runs on its own. An incident with object storage is the store's:

- Cloudflare R2, the live store: [storage-r2 runbook](../storage-r2/runbook.md).
- Amazon S3, the fallback: [storage-s3 runbook](../storage-s3/runbook.md).

A failure that shows on both stores at once with the same error (every signed URL refused, every answer timing out) points at this shared code rather than at a vendor: check the latest deploy that changed `packages/adapters/s3-api`, and roll back to the last build that passed on staging (design 9.3).
