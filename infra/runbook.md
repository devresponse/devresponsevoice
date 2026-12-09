# Runbook: infrastructure

Deploys, promotion, backups, the restore to a chosen minute with the deletion replay, and the drill (design 4.4, 7.7, 9.3, NF-17). Commands run from the repository's root on the operator's own computer, with the Railway CLI, `wrangler`, `rclone`, `gpg`, octoDNS, Bun or Node 24. **No key goes into GitHub, a file or a chat**: Railway's secret store, the operator's shell or password manager only (AGENTS.md, "Where keys live").

Names: environments `staging` and `production`; services `postgres`, `edge`, `runner`, `parser`; buckets `voice-files-<env>`, `voice-backups-<env>`, `voice-deletion-log-<env>`.

## First setup (STATUS.md, human track H1)

Do it for staging first, then production.

1. **Buckets.** In Cloudflare R2: `wrangler r2 bucket create voice-files-<env>`, `… voice-backups-<env>`, `… voice-deletion-log-<env>`. Then the rules:
   ```sh
   wrangler r2 bucket lifecycle set voice-files-<env> --file infra/r2/files-lifecycle.json
   wrangler r2 bucket lifecycle set voice-deletion-log-<env> --file infra/r2/deletion-log-lifecycle.json
   wrangler r2 bucket lock set voice-deletion-log-<env> --file infra/r2/deletion-log-lock.json
   wrangler r2 bucket lock set voice-backups-<env> --file infra/r2/backups-lock.json
   ```
   No lifecycle rule on the backups bucket: WAL-G alone deletes there, and only what is older than 30 days. Its lock refuses any delete before then, so a compromised database server can't wipe the backups with its own token. Make two R2 API tokens per environment: one with object read and write on `voice-backups-<env>` only (for Postgres), one with read on `voice-deletion-log-<env>` only (for restores). W1-SUPB's adapters get their own tokens for the files and the log.
2. **Backup key.** On your computer: `gpg --quick-gen-key 'Voice backups <env>' rsa3072 sign never`, add an encryption subkey (`gpg --quick-add-key <fingerprint> rsa3072 encr never`), export the public key (`gpg --armor --export`) for Railway, and keep the private key offline with the KMS key material (QUESTIONS.md Q4). Without it no backup can be read.
3. **Railway project.** Create the project with environments `staging` and `production`, and connect Railway's GitHub app to `devresponse/devresponsevoice` (its own connection: no Railway token in GitHub). The CLI runs the file with Node 24 and reads every package's `env.ts`, so run it from a checkout of `main` with `bun install` done. Then:
   ```sh
   railway link            # the project, environment staging
   railway config plan --file infra/railway/project.ts
   railway config apply --file infra/railway/project.ts
   ```
   For production, link it and add `PROMOTE_COMMIT=<commit>` (see "Promote"). The plan must show production's services with no branch and no automatic deploys (QUESTIONS.md Q3). Read every plan against "Reading a plan" below before you apply it.
4. **Variables Railway keeps.** On `postgres`: `POSTGRES_PASSWORD` and `VOICE_DB_PASSWORD` (long random values; make them sealed), `AWS_ENDPOINT` (`https://<account>.r2.cloudflarestorage.com`), `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the backups token), `WALG_PGP_KEY` (the **public** key). On `edge`: `KIT_URL`, `VOICE_UI_ORIGIN`. Other packages' variables are added as they arrive (their `env.ts`).
5. **Domains.** On `edge`, add the custom domain `staging.voice.devresponse.com` (staging) or `voice.devresponse.com` (production). Put the targets and verification records Railway shows into `infra/dns/zones/voice.devresponse.com.yaml` through a pull request, replacing the `.invalid` placeholders (and the list in `test/files.test.ts`). Delegate `voice.devresponse.com` from `devresponse.com` with the NS records Cloudflare gives. Then, with a zone-scoped `CLOUDFLARE_TOKEN` in your shell: `octodns-sync --config-file=infra/dns/config.yaml` (prints the plan), then again with `--doit`.
6. **Check.** Postgres's log shows `voice-backup: base backup done`; `wal-g backup-list` in its shell lists one. The edge answers `https://<domain>/healthz`. Deploy staging twice and check in the runner's deployment that the old copy stays up during its draining time (1,860 s; QUESTIONS.md Q6). Then run the drill below on staging.

## Reading a plan

`railway config apply` makes the environment match the file: what the file doesn't name, it deletes. Read the plan (`railway config plan`) first, and **stop, applying nothing,** when it:

- **deletes a variable.** The file keeps every variable a package declares, read from the packages' `env.ts` when the CLI runs it, so a deletion means someone set a variable no package declares, or the checkout is behind the commit being deployed. Plan from an up-to-date checkout (`git pull`, `bun install`); if the variable is still deleted, it belongs in a package's `env.ts`, through that package's pull request.
- **creates or changes a kept variable's value.** A kept variable is `preserve()`d: the plan should leave it alone, whether or not Railway holds a value. Railway's documentation doesn't say what a plan shows for a kept variable Railway doesn't hold yet (QUESTIONS.md Q11). If the plan proposes a value or an error for one, stop and set the variable in Railway first.
- **redeploys `postgres` when `infra/postgres/` hasn't changed** between the commit it runs and the one you apply: `git diff --quiet <running> <new> -- infra/postgres` exits 0. A new commit for Postgres's source may restart production's database on every promotion (QUESTIONS.md Q12). Until that is settled, apply production only when the plan leaves `postgres` alone or its files changed, and otherwise ask the integrator.
- **deletes a service, a volume or a domain.**

## Deploys and promotion (9.3)

- **Staging:** every merge to `main` deploys on its own, after the commit's GitHub checks pass. Before the new edge and runner start, `infra/railway/migrate.sh` applies the migrations. Postgres rebuilds only when `infra/postgres/` changes.
- **Promote to production:** pick the commit staging runs and has passed its checks there (Railway, staging, any app service, the deployment's commit). Check the release gates of design 20.4. Then, linked to production, from a checkout of that same commit (`git checkout <commit>`, `bun install`), so the file keeps exactly the variables that commit declares:
  ```sh
  PROMOTE_COMMIT=<full 40-character commit> railway config plan  --file infra/railway/project.ts
  PROMOTE_COMMIT=<full 40-character commit> railway config apply --file infra/railway/project.ts
  ```
  Without `PROMOTE_COMMIT` the file refuses production. Read the plan against "Reading a plan" first: Postgres's source moves to that commit too, and whether Railway then restarts it is not yet known (QUESTIONS.md Q12).
- **Roll back:** promote the previous commit the same way, or redeploy the previous production deployment in Railway.

## Backups (4.4, 7.7)

- WAL ships to `s3://voice-backups-<env>/walg` when a segment fills and at least every 60 s, so at most about a minute is lost (NF-17). A base backup runs daily; after each, `wal-g delete before FIND_FULL <30 days ago> --confirm` removes what no minute of the last 30 days needs.
- Check: in the postgres service's shell, `wal-g backup-list --detail`. The newest base backup is under a day old and the oldest a little over 30 days. An alert on "any backup older than 30 days" reads the same list (13.4).
- Legal hold: `wal-g backup-mark <backup>` makes one permanent; write down why and until when, and `wal-g backup-mark -i <backup>` when the hold ends.

## Restore to a chosen minute (7.7 "Restores")

1. **Stop the traffic.** In Railway set `edge` and `runner` to 0 replicas (this pauses the outbox, the jobs and webhook delivery). Leave the old `postgres` running if it still runs: it is the evidence.
2. **Choose the minute**, in UTC, such as `2026-12-09T14:05:00Z`.
3. **Make the restored server.** Add a service `postgres-restored`, from the same repository and `infra/postgres/Dockerfile`, with a new volume at `/var/lib/postgresql` and no domain. Variables: the same as `postgres`, except `RESTORE_TARGET_TIME=<the minute>`, `RESTORE_FROM_PREFIX=s3://voice-backups-<env>/walg`, `WALG_S3_PREFIX=s3://voice-backups-<env>/walg-<date>` (the restored server archives to a new prefix), and `WALG_PGP_KEY` the **private** key for now. Deploy it.
4. **Wait for the promotion.** Its log shows `voice-restore: fetching base_…`, then Postgres's `recovery stopping before commit …` or `consistent recovery state reached`, and `database system is ready to accept connections`. In its shell, `psql -U postgres -d voice -Atc 'SELECT pg_is_in_recovery()'` prints `f`. A minute before the oldest backup fails with `no base backup … finished before`.
5. **Replace the key.** Set `WALG_PGP_KEY` on `postgres-restored` back to the public key and redeploy it; it then takes its first base backup.
6. **Replay the deletions.** Copy the log and replay it from your computer, through a temporary TCP proxy on `postgres-restored` (Railway, Settings, Networking):
   ```sh
   rclone copy r2:voice-deletion-log-<env> ./deletion-log        # the log's read-only token
   DATABASE_URL='postgresql://voice:<password>@<proxy host>:<port>/voice' \
     bun infra/src/cli.ts replay --log ./deletion-log --after <the minute>            # a dry run: read the report
   DATABASE_URL='…' bun infra/src/cli.ts replay --log ./deletion-log --after <the minute> --apply
   ```
   The replay reads from 10 minutes before the minute, because an entry and its row's commit can fall on either side of it and clocks differ; a deletion replayed twice is harmless. Remove the TCP proxy, and delete `./deletion-log`.
7. **Reconcile.** Run the storage reconciler (W1-KNOW's drift job, 7.6) once the runner is back, before reopening the edge to callers.
8. **Switch.** Point `DATABASE_URL` of `edge` and `runner` at `postgres-restored` (the same value with `postgres` replaced by `postgres-restored`), then bring the runner, and last the edge, back to their replicas. Bring `infra/railway/project.ts` up to date in a pull request (the new service and prefix) before the next `railway config apply`, which would otherwise point them back.
9. **Afterwards.** Keep the old service and volume until the incident is closed, then delete them. Write down the minute, the replay's report and the times.

## Drill (NF-17; card W1-INFRA)

**On staging,** before inbound goes to production and then every quarter: run "Restore to a chosen minute" on staging with a minute after some test data was made and before a knowledge document was deleted, and check that the restored database holds the data and that the deletion is `running` again after the replay. Then switch back to `postgres` and delete `postgres-restored` and its volume. Its backup prefix is locked for 30 days: delete it after that (`rclone purge r2:voice-backups-staging/walg-<date>`).

**Locally,** after any change to `infra/postgres/`, the replay or the deletion log (needs Docker and gpg; about 75 s, mostly waiting for the next whole minute):

```sh
docker build -f infra/postgres/Dockerfile -t voice-postgres:local .
bun infra/src/drill.ts && node infra/src/drill.ts
```

It starts an S3-compatible store and Voice's Postgres in containers, takes an encrypted base backup with the public key, writes rows and deletions before and after the next whole minute, stops the server, restores a new one to that minute with the private key, replays the log through `rclone`, and checks each step. `drill passed` ends a good run.
