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
   No lifecycle rule on the backups bucket: WAL-G alone deletes there, and only what is older than 30 days. Its lock refuses any delete before then, so a compromised database server can't wipe the backups with its own token. Make two R2 API tokens per environment: one with object read and write on `voice-backups-<env>` only (for Postgres), one with read on `voice-deletion-log-<env>` only (for restores). W1-SUPB's adapters get their own tokens for the files and the log; the log's go into `R2_DELETION_LOG_BUCKET`, `R2_DELETION_LOG_ACCESS_KEY_ID` and `R2_DELETION_LOG_SECRET_ACCESS_KEY` on the edge and the runner, which the file keeps (step 5).
2. **Backup key.** On your computer: `gpg --quick-gen-key 'Voice backups <env>' rsa3072 sign never`, add an encryption subkey (`gpg --quick-add-key <fingerprint> rsa3072 encr never`), export the public key (`gpg --armor --export`) for Railway, and keep the private key offline with the KMS key material (QUESTIONS.md Q4). Without it no backup can be read.
3. **Image access (once, Yuri).** CI publishes the app image to `ghcr.io/devresponse/devresponsevoice`. The package came out public with the first publish on 9 December 2026 (a pull of `main-bun` without signing in works), so there is nothing to change: check it once in GitHub, on the `devresponse` account's profile (a user account, not an organization), the **Packages** tab, `devresponsevoice`, which shows **Public**. Keep it public: the code is public already, so the image shows nothing new, and Railway follows only public images: it doesn't auto-update an image from a private registry ([docs](https://docs.railway.com/deployments/image-auto-updates)). If it must ever be private, make a GitHub token with `read:packages` only, put it in Railway alone (each app service, **Settings**, **Source**, registry credentials), and know that staging then no longer follows `main-bun` on its own: redeploy it by hand after a merge (QUESTIONS.md Q13).
4. **Railway project.** Create the project with environments `staging` and `production`, and connect Railway's GitHub app to `devresponse/devresponsevoice` for Postgres's build (its own connection: no Railway token in GitHub). The CLI runs the file with Node 24 and reads every package's `env.ts`, so run it from a checkout of `main` with `bun install` done. Then:
   ```sh
   railway link            # the project, environment staging
   railway config plan --file infra/railway/project.ts
   railway config apply --file infra/railway/project.ts
   ```
   For production, link it and add `PROMOTE_IMAGE` and `POSTGRES_COMMIT` (see "Promote"). The plan must show production's app services on an image digest with auto-updates off, and `postgres` with no branch (QUESTIONS.md Q3). Read every plan against "Reading a plan" below before you apply it.
5. **Variables Railway keeps.** On `postgres`: `POSTGRES_PASSWORD` and `VOICE_DB_PASSWORD` (long random values; make them sealed), `AWS_ENDPOINT` (`https://<account>.r2.cloudflarestorage.com`), `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the backups token), `WALG_PGP_KEY` (the **public** key). On `edge`: `KIT_URL`, `VOICE_UI_ORIGIN`. Other packages' variables are added as they arrive (their `env.ts`).
6. **Domains.** On `edge`, add the custom domain `staging.voice.devresponse.com` (staging) or `voice.devresponse.com` (production). Put the targets and verification records Railway shows into `infra/dns/zones/voice.devresponse.com.yaml` through a pull request, replacing the `.invalid` placeholders (and the list in `test/files.test.ts`). Delegate `voice.devresponse.com` from `devresponse.com` with the NS records Cloudflare gives. Then, with a zone-scoped `CLOUDFLARE_TOKEN` in your shell: `octodns-sync --config-file=infra/dns/config.yaml` (prints the plan), then again with `--doit`.
7. **Check.** Postgres's log shows `voice-backup: base backup done`; `wal-g backup-list` in its shell lists one. That first backup usually comes before the first migration, so its report of the `backups` switch fails and is logged (`could not report the backups switch`); once the edge has migrated, `rm /var/lib/postgresql/voice/last-backup` in the postgres shell takes a round within 10 minutes and the switch reports (see "Alert" under "Backups"). The edge answers `https://<domain>/healthz`. Deploy staging twice and check in the runner's deployment that the old copy stays up during its draining time (1,860 s; QUESTIONS.md Q6). Then run the drill below on staging.

## Reading a plan

`railway config apply` makes the environment match the file: what the file doesn't name, it deletes. Read the plan (`railway config plan`) first, and **stop, applying nothing,** when it:

- **deletes a variable.** The file keeps every variable a package declares, read from the packages' `env.ts` when the CLI runs it, so a deletion means someone set a variable no package declares, or the checkout is behind the commit being deployed. Plan from an up-to-date checkout (`git pull`, `bun install`); if the variable is still deleted, it belongs in a package's `env.ts`, through that package's pull request.
- **creates or changes a kept variable's value.** A kept variable is `preserve()`d: the plan should leave it alone, whether or not Railway holds a value. Railway's documentation doesn't say what a plan shows for a kept variable Railway doesn't hold yet (QUESTIONS.md Q11). If the plan proposes a value or an error for one, stop and set the variable in Railway first.
- **changes `postgres`'s source when you meant only to promote the app.** Production's database is pinned to `POSTGRES_COMMIT` on its own (QUESTIONS.md Q12): pass the commit it runs now, and the plan leaves it alone.
- **deletes a service, a volume or a domain.**

## Deploys and promotion (9.3)

- **Staging:** after a merge, CI checks the commit, builds and checks both images, and publishes them as `sha-<commit>-bun` and `sha-<commit>-node`, then moves `main-bun` to it while the commit is still `main`'s head. Staging's app services follow `main-bun` with Railway's image auto-updates. Railway caches what a tag points to for up to a few hours, so staging can trail `main` by that long ([docs](https://docs.railway.com/deployments/image-auto-updates)); to deploy now, redeploy the service in Railway (staging, the service, **Deployments**, **Redeploy**). Before the new edge and runner start, `infra/railway/migrate.sh` applies the migrations. Postgres builds from `main` and rebuilds only when `infra/postgres/` changes.
- **Promote to production** (one command, the exact image staging tested):
  1. Find the image staging runs: Railway, staging, `edge`, the active deployment's image digest (`sha256:…`). Look up its commit:
     ```sh
     gh api 'users/devresponse/packages/container/devresponsevoice/versions?per_page=100' \
       --jq '.[] | select(.name == "sha256:<digest>") | .metadata.container.tags'
     ```
     The tag `sha-<commit>-bun` names the commit. Check the release gates of design 20.4 for it.
  2. Find the commit production's database runs: Railway, production, `postgres`, the active deployment's commit. Keep it, unless this promotion also carries a change in `infra/postgres/` that staging has run: then use the new commit.
  3. From a checkout of the app's commit (`git checkout <commit>`, `bun install`), so the file keeps exactly the variables that commit declares, linked to production:
     ```sh
     export PROMOTE_IMAGE=ghcr.io/devresponse/devresponsevoice@sha256:<digest> POSTGRES_COMMIT=<40-character commit>
     railway config plan  --file infra/railway/project.ts
     railway config apply --file infra/railway/project.ts
     ```
     The file refuses production without both, and refuses a tag or another registry in place of the digest. Read the plan against "Reading a plan" first. The edge and the runner migrate before the new copies start, as on staging.
- **Roll back:** promote the previous digest the same way (Railway, production, the previous deployment's image), or redeploy the previous production deployment in Railway. A migration doesn't roll back: the previous image runs on the newer schema.

## Backups (4.4, 7.7)

- WAL ships to `s3://voice-backups-<env>/walg` when a segment fills and at least every 60 s, so at most about a minute is lost (NF-17). A base backup runs daily; after each, `wal-g delete before FIND_FULL <30 days ago> --confirm` removes what no minute of the last 30 days needs.
- Check: in the postgres service's shell, `wal-g backup-list --detail`. The newest base backup is under a day old and the oldest a little over 30 days. The `backups` switch below watches the same list every day.
- Legal hold: `wal-g backup-mark <backup>` makes one permanent; write down why and until when, and `wal-g backup-mark -i <backup>` when the hold ends. A backup under a hold is left out of the `backups` switch's age, so a hold doesn't page.

### Alert: the `backups` dead man's switch (13.4)

After each daily base backup **and** its `wal-g delete` both succeed, the loop reports the age of the oldest base backup kept, counted from its start and leaving out legal holds, to `dead_mans_switches` in the voice database (`postgres/voice-backups-switch.sql`), and logs `voice-backup: reported the backups switch: the oldest base backup kept is <ms> ms old`. W1-OPS pages when no report came for **26 hours**, or a report's age passes **32 days** (contracts `DEAD_MANS_SWITCHES.backups`; QUESTIONS.md Q14). The newest report, in the postgres service's shell:

```sh
psql -U postgres -d voice -c "SELECT age_ms / 86400000.0 AS days, reported_at FROM dead_mans_switches WHERE name = 'backups'"
```

- **No report for 26 hours.** Read the last `voice-backup:` lines in `postgres`'s log; the error just above each says why.
  - `base backup failed` or `retention failed`: usually the R2 token, the bucket's lock or the network. Fix it, then take a round now: `rm /var/lib/postgresql/voice/last-backup` in the postgres shell; the loop backs up within 10 minutes, deletes and reports.
  - `could not report the backups switch`: the backup and the delete worked, the report didn't. On a new server before its first migration this is expected: the function doesn't exist yet. Otherwise check the function is there (`psql -U postgres -d voice -c '\df voice_report_dead_mans_switch'`) and the database accepts writes, then take a round as above.
  - No `voice-backup:` line for a day: the loop isn't running. Redeploy `postgres`; the loop starts with the server. WAL archiving is watched apart from this, by the `wal_archive` switch.
- **Age past 32 days.** The deletes run but keep a backup they shouldn't: `wal-g backup-list --detail` shows which. If it is held on purpose, mark it permanent (above) and write down why. Otherwise read the delete's output in the log, and ask the integrator before deleting anything by hand: only `wal-g delete` may delete, and the bucket's lock refuses anything younger than 30 days.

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

**Locally,** after any change to `infra/postgres/`, the replay or the deletion log (needs Docker and gpg; about 80 s, mostly waiting for the next whole minute):

```sh
docker build -f infra/postgres/Dockerfile -t voice-postgres:local .
bun infra/src/drill.ts && node infra/src/drill.ts
```

It starts an S3-compatible store and Voice's Postgres in containers, takes an encrypted base backup with the public key, checks the `backups` switch (a report before the first migration fails and is logged; the next round reports the oldest backup's age; a legal hold is left out), writes rows and deletions before and after the next whole minute, stops the server, restores a new one to that minute with the private key, replays the log through `rclone`, and checks each step. `drill passed` ends a good run.
