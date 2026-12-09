# infra

`@devresponse/voice-infra`, owned by W1-INFRA (design 20.2, 20.5): the Railway configuration for the edge, the runner and the parser, in staging and production; the Postgres image with pgvector and WAL-G backups to R2; the deletion-log bucket; the point-in-time restore script with the deletion replay; and the DNS zone. `infra/aws/` and `infra/dns-2/` are W3-AWS's.

The integrator created this folder and listed it in the root `workspaces` so that W1-INFRA never edits a root file. W1-INFRA's brief is `docs/briefs/W1-INFRA.md`.
