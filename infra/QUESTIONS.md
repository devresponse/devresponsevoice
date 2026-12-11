# infra: questions

Questions the design doesn't answer, with the reading W1-INFRA took (AGENTS.md rule 9). Each is the most conservative reading found; the ones marked **for the integrator** or **for Yuri** need a decision.

### Q1. What does the deletion log hold, where, and for how long? (for the integrator)

**Design.** 7.7 "Restores": every deletion record is also written, IDs only, as an append-only object in a separate bucket, replayed after a restore. The brief: W1-KNOW and W1-API write the records; W1-INFRA provides the bucket, its retention and the replay. Nothing fixes the object's key or body.

**Reading.** One object per change of a `deletions` row, never overwritten: key `deletions/{YYYY}/{MM}/{DD}/{logged_at}.{id}.{status}.json`, body `{ logged_at, record }` with `record` checked by the contracts' `DeletionRecordSchema` (`src/deletion-log.ts`: `deletionLogKey`, `deletionLogEntry`). The bucket, `voice-deletion-log-{environment}`, has a lock rule that refuses overwrites and deletes for 30 days (`BACKUP_RETENTION_DAYS`) and a lifecycle rule that deletes entries after 37 days: any minute of the last 30 days can be restored, and its base backup can be a day older. **Change request needed:** W1-KNOW and W1-API can't import `infra/`, so the key and body belong in `packages/contracts` (for example beside `DeletionRecordSchema` in `documents.ts`), with these two functions. This PR keeps them here until the integrator moves them.

**Decided** (integrator, review of #34; #36): the key and the entry are contracts now (`documents.ts`, contracts Q245), and infra imports them. A new deletion's `running` entry is written before the transaction that inserts its row commits, so no accepted deletion is lost to a restore; later changes are logged after their commit. The replay therefore reads from 10 minutes before the restore point (`REPLAY_MARGIN_MS`): an entry logged before the point for a row committed after it, or clocks that differ, lose nothing.

### Q2. What does "replay a deletion" do to the restored database? (for the integrator: W1-KNOW and W1-API)

**Design.** 7.7: the runbook "replays every deletion logged after the restore point, runs the reconciler, and only then reopens". Each step of the deletion workflow can safely run twice.

**Reading.** The replay puts the restored database back into "deletion requested" and lets the owners' jobs do the work: it writes each logged deletion's row back as `running`, with `verified_at` null and no stores (inserting it if the restore rewound it), and sets a knowledge document to `deleting` when `kb_docs` exists. It touches no other table: an organization purge gets its row back only. This needs W1-KNOW's deletion job and W1-API's organization purge to pick up every `running` row when they start (a sweep), not only the rows they queued themselves. The replay runs in one transaction, refuses a log entry whose restored row names another subject, and is a dry run unless `--apply`.

**Decided** (integrator, review of #34): the sweep goes into the W1-KNOW and W1-API briefs.

### Q3. How does a person promote a build to production in one step? (for Yuri)

**Design.** 9.3: production gets a build only when a person promotes one that passed its checks on staging, in one step. The brief: in Railway, with no Railway token in GitHub.

**Finding.** Railway can't promote the image staging built: its staff answer is to publish images to an outside registry and deploy them by digest ([Railway Central Station](https://station.railway.com/questions/promote-exact-railway-built-image-digest-36c9d47f)). Railway's "Config as Code" (`railway.json`) is deprecated, closed to new services and stops on 2027-01-01; its replacement is Infrastructure as Code, a TypeScript file applied with the Railway CLI ([docs](https://docs.railway.com/infrastructure-as-code)).

**Decided** (Yuri, 2026-12-09): production runs the exact image staging tested, from GitHub's registry. CI (`.github/`, the integrator's) publishes each checked `main` build as `ghcr.io/devresponse/devresponsevoice:sha-<commit>-bun` (and `-node`) with GitHub's own token and moves `main-bun`. `infra/railway/project.ts` gives staging's app services `main-bun` with Railway's image auto-updates, and production's the digest in `PROMOTE_IMAGE` (anything but `ghcr.io/devresponse/devresponsevoice@sha256:<64 hex>` is refused), auto-updates off. Promotion is one `railway config apply` a person runs (runbook, "Promote to production"). No Railway token in GitHub.

### Q4. How are the backups encrypted, and where is the key? (for Yuri)

**Design.** 4.4: WAL-G, "encrypted with our own key".

**Reading.** WAL-G's OpenPGP encryption (`WALG_PGP_KEY`), because it needs no C library (libsodium would), so WAL-G builds as one static binary. The database server holds only the **public** key: it can write backups but not read them. The private key stays offline with Yuri, escrowed like the KMS key material (7.1 "Secrets"), and goes into a restore service's variables only during a restore. The local drill does exactly that, with a key made for the run.

**Decided** (Yuri, 9 December 2026, item 2 of the open decisions after Wave 1): as read. Yuri makes one key pair for each environment and gives it a passphrase, kept offline with the private key (runbook, "First setup", step 2). A restore sets `WALG_PGP_KEY` to the private key and `WALG_PGP_KEY_PASSPHRASE` to its passphrase, and both go back to the public key alone once the restored server is promoted (runbook, "Restore to a chosen minute", steps 3 and 5). The local drill's key has no passphrase, so the first drill on staging is the first restore with one.

### Q5. Which DNS zone, at which provider? (for Yuri)

**Design.** 7.1: one DNS provider, a second from phase 3, "the zone as code"; 5 names octoDNS. No domain or provider is named; `voice.devresponse.com` appears only as an example.

**Reading.** The zone is the subdomain `voice.devresponse.com`, delegated from `devresponse.com` with NS records, so octoDNS never touches the kit's records in the parent zone. Production's edge is the zone's apex, staging's `staging.voice.devresponse.com`. The provider is Cloudflare, already used for R2. The targets come from Railway when the custom domains are added, so the zone holds placeholders ending in `.invalid` until then.

**Decided** (Yuri, 9 December 2026, item 3 of the open decisions after Wave 1): as read.

**Amended** (Yuri, 11 December 2026, on a card in the project thread): production's edge moves to `api.voice.devresponse.com`, because the zone's apex, `voice.devresponse.com`, is now the Voice UI's production host, beside the kit at `auth.devresponse.com` in the parent zone (Q15, "The hosts"). Staging's edge stays at `staging.voice.devresponse.com`. The UI's records come into the zone file when the UI is deployed there. Checked with octoDNS 1.22 while making the change: the zone file's names were out of the order that `enforce_order` makes octoDNS refuse, and the documented commands ran from the repository root, where octoDNS doesn't find `./zones`. Both are fixed, and `infra/test/files.test.ts` now holds the order.

### Q6. Can Railway keep a deploying runner for a whole call? (for Yuri, contracts Q196)

**Design.** 9.3: a deploying runner stops taking leases and stays up until its last call ends, at most the plan's call limit (30 minutes), "using Railway's deployment overlap and draining settings *(verify the maximum)*".

**Finding.** Railway's documentation of overlap and draining gives no maximum ([deployment teardown](https://docs.railway.com/deployments/deployment-teardown)). Its schema takes `drainingSeconds` as a number, with no limit stated.

**Reading.** The runner's draining time is 1,860 s: the 30-minute limit plus a minute. The first staging deploy checks that Railway keeps it (runbook, "First setup", last step). If Railway caps it lower, the call limit has to come down with it, which goes back to Yuri. Stopping new leases on `SIGTERM` and exiting after the last call is the runner's code (W1-RUN), not this package's.

**Decided** (Yuri, 9 December 2026, item 4 of the open decisions after Wave 1): as read. If the first staging deploy shows Railway keeping the old runner for less than 1,860 s, the call limit comes down to match, and that goes back to Yuri.

### Q7. May infra use Railway's npm package? (for the integrator, composition Q2)

**Design.** Composition Q2: `infra` names no vendor SDK.

**Reading.** Railway's Infrastructure as Code is written against `railway/iac` from the `railway` package, which the Railway CLI also runs. It is a dev dependency of this package only, pinned to 3.20.3: the image installs without dev dependencies, and no product code imports it. Only `infra/railway/project.ts` and its test do. It is not in the layout's vendor list, so the composition check passes.

**Decided** (integrator, review of #34): accepted, as Railway's own package for its own configuration.

### Q8. How do services reach the database, and as whom?

**Reading.** Over Railway's private network only: Postgres has no public domain and no TCP proxy. The services log in as `voice`, which owns the `voice` database and may create roles (the migrations make `voice_app` and the others), and is not a superuser. The first start makes it, and creates pgvector as the superuser (`infra/postgres/initdb/10-voice.sh`). Both passwords live only in Railway. During a restore the replay needs a database connection; the runbook opens a temporary TCP proxy on the restored service for it and removes it afterwards.

### Q9. Who schedules base backups, and who alerts on old ones?

**Reading.** The Postgres container itself: beside the server, a loop takes a base backup when the last is a day old and then runs `wal-g delete before FIND_FULL <30 days ago> --confirm` (`infra/postgres/voice-backup.sh`). The backups bucket is locked for 30 days (`r2/backups-lock.json`): the server's token must be able to delete for WAL-G's retention, and the lock keeps a compromised server from deleting anything younger, which WAL-G never does. 7.7's alert on "any backup older than 30 days" is monitoring (13.4, W1-OPS): the loop reports it as the `backups` dead man's switch (Q14), and the runbook's "Alert" entry says what to do when it pages.

### Q10. How many parser copies?

**Design.** 7.7: the parser takes "one or two files at a time"; 4.4 asks for two copies of the edge and the runner only.

**Reading.** One copy in each environment. A deploy overlaps the new copy for 30 s, and a missing parser only delays documents, which the runner's job retries.

### Q11. Which variables does the Railway file name, and what does a plan do with a kept one Railway doesn't hold? (review of #34)

**Finding.** `railway config apply` makes an environment match the file and deletes a service variable the file doesn't name, so a key someone sets in Railway would be deleted by the next apply.

**Reading.** `infra/railway/project.ts` calls core's `discoverEnv` when it runs and keeps (`preserve()`) every variable each role's packages declare, except the values it sets itself (`serviceVariables` in `src/topology.ts`). Nothing is kept by hand, so a package that declares a variable needs no change in `infra/`. Railway's CLI (5.79.0) evaluates the file with Node (`node --experimental-strip-types`, an embedded script that imports the file), so the dynamic imports work; checked by running that script on Node 24 against this file from a checkout with `bun install` done. Railway's documentation doesn't say what a plan shows for a kept variable that Railway doesn't hold yet (such as `JOBS_POOL_MAX`, which has a default). The runbook ("Reading a plan") stops on a plan that deletes a variable, or that proposes a value or an error for a kept one. Check this at the first staging plan and record what it shows here.

### Q12. Does a promotion restart production's Postgres? (review of #34)

**Finding.** Postgres's source is pinned to the same commit as the app services. Whether Railway redeploys a commit-pinned service whose watch patterns don't match the change is not documented, so a promotion may restart production's database every time.

**Decided** (with Q3, 2026-12-09): Postgres keeps building from `infra/postgres/` with Railway's GitHub connection: staging from `main` (rebuilt only when its watch patterns match), production pinned to `POSTGRES_COMMIT`, apart from the app's image. A promotion passes the commit production's database runs now, so the plan leaves it alone; a person moves it only to promote a change in `infra/postgres/` that staging has run. Publishing the Postgres image from CI too would work the same way (a second digest), so it isn't needed.

### Q13. How quickly does staging follow `main-bun`, and what if the package stays private?

**Finding.** Railway follows a non-semver tag on Docker Hub or GHCR and redeploys when it points to a new image, but caches what the tag points to for up to a few hours, and doesn't auto-update images from private registries ([docs](https://docs.railway.com/deployments/image-auto-updates); [staff answer](https://station.railway.com/questions/railway-auto-updates-not-triggering-on-g-d61b1b92)). The IaC SDK's `autoUpdates.type` offers `disabled`, `patch` and `minor`; its docs don't say which a non-semver tag needs.

**Reading.** The package is public (runbook, setup step 3) and staging's services set `autoUpdates.type: 'patch'` with no schedule (any time). Staging may trail `main` by a few hours; a person redeploys in Railway to see a merge sooner. A faster path would be a workflow calling Railway's API after publishing, which needs a Railway token in GitHub, which the brief rules out. Check at the first staging deploy that a move of `main-bun` is picked up, and record the delay here.

### Q14. What does the `backups` dead man's switch report, and when? (integrator, after #128; contracts Q269)

**Design.** 13.4: a dead man's switch on "any backup older than 30 days" (7.7). Contracts `DEAD_MANS_SWITCHES.backups`: the age of the oldest base backup kept, reported after each successful daily backup and its `wal-g delete`, by SQL from the Postgres image; it fires after 26 hours with no report or past 32 days. The integrator's brief: a failed backup or delete reports nothing, and a report that fails is logged and never stops the loop.

**Reading.**
- The loop runs `postgres/voice-backups-switch.sql` as the superuser over the socket in the voice database, with `wal-g backup-list --json --detail` as a psql variable. The SQL takes the oldest `start_time` and counts the age with the database's `now()`, the clock that times the report. A backup's start is the earliest moment it holds, so it gives the larger of the two ages a backup has, which is the conservative one for an "older than" alert.
- A backup an operator marked permanent under a legal hold (runbook, "Backups") is left out. Counted, it would page every day the hold lasts and hide a real retention failure behind a known one. `wal-g delete before` skips permanent backups without failing, so a hold doesn't stop the reports either. If no other backup is listed, nothing is reported, which can't happen right after a successful backup, and the switch goes stale.
- The loop now times the next round from the start of the last backup, not its end. Rounds start within 10 minutes (the check interval) of the backup falling due, so reports come every 24 hours plus at most 10 minutes, plus the difference between two days' backup lengths: well inside 26 hours. Timed from the end, each day's backup and report would drift later by the backup's length.
- The first base backup of a new server comes before the first migration, so its report fails and is logged. The first report then comes with the next day's backup, or at once if someone removes the loop's marker after migrating (runbook, first setup step 7). The list goes through the command line, which caps one argument at 128 KiB, or about 200 backups. Past that the report fails, is logged, and the switch pages: far beyond 31 days of daily backups and any likely number of holds.
- The local drill checks the failed first report, the age against WAL-G's own list, the legal hold and a restored server's report; `test/backups-switch.test.ts` runs the SQL against the migrated database.

### Q15. How does the prototype run Voice without AWS, backups or a second kit? (integrator, prototype)

**Ask** (Yuri, 10 December 2026): a deployable prototype with the kit and Voice in one Railway project and one Postgres 18 container (docs/deployment/railway-prototype.md).

**Reading.**
- Two databases on one server, `voice` and `kit`, each owned by its own non-superuser role and closed to `PUBLIC` (`postgres/initdb/20-kit.sh`, which does nothing where `KIT_DB_PASSWORD` is unset, so staging and production are unchanged). No connection crosses them, so design 6.4 and NF-15 hold; CI checks that `voice` can't open `kit`.
- `NODE_ENV=prototype` with `CREDENTIALS_KEY_WRAPPER=local`: packages/credentials refuses the local wrapper only where `NODE_ENV` is `production`, and nothing else in Voice reads `NODE_ENV`. The prototype holds test keys only, so it needs no AWS account. `KMS_KEY_ID` gets a placeholder because the edge requires it to start.
- `VOICE_BACKUPS=off`, with the `wal_archive` and `backups` switches off: a prototype has nothing worth restoring and no R2 bucket.
- The kit reads the client's address from `x-real-ip` (`CLIENT_IP_SOURCE`), which Railway's proxy sets.
- The kit's Vercel crons run as a Railway cron service on the kit's image at 08:00 UTC, calling the same routes with `CRON_SECRET`.
- No kit code changes: the kit already ships a standalone production image, and its build stage runs its migrations and seed.
- To check at the first live deploy, and record here: template functions in a generated template, a cron service on an image, and the delay before Railway follows a moved `main-` tag (Q13).
- Seen on the first live deploys (Yuri, 11 December 2026): `railway config apply` deploys each service it creates at once, before any domain exists, so `${{kit.RAILWAY_PUBLIC_DOMAIN}}` resolved empty and the edge and the runner refused `KIT_URL`; those doomed deployments then held Hobby's 3 deploy slots until their health checks gave up. So the first apply now creates every service without its image (a service without one deploys nothing, and the apply leaves an undeclared source alone), and each later apply gives the next wave its image (`PROTOTYPE_SOURCES`, src/prototype-deploy.ts "The order of the deploy"). Railway's CLI refuses a plain `railway redeploy` while the latest deployment is building, deploying or removed, or when there is none, so `up` deploys again with `--from-source` (CLI 5.70 and later). To confirm on the next live deploy: that creating a service without an image starts no deployment, that a domain can be made for it, and that giving it its image starts one (`up` starts one itself after 90 s if not).
- The kit's email (Yuri, 11 December 2026: "Deployed instance never delivers any email"). The prototype set no `EMAIL_PROVIDER`, so the kit ran in its outbox-only mode, which records every email and sends none. The kit sends only with Resend or Mailgun, so the prototype takes the operator's own provider, optionally: the provider, the sender and Mailgun's domain in the settings file, the key in the secrets file, never in GitHub. The kit refuses an `EMAIL_PROVIDER` that is set but empty, so the definition declares the email variables only with a provider. Railway's apply removes the variables a file doesn't declare (a Railway engineer on Railway's help forum, station.railway.com, "IaC: no way to leave environment variables unmanaged"), so the deploy command passes the email (`PROTOTYPE_EMAIL`) on every apply, and the file declares none for a template. `up` now also sets the vendor keys and the email again whenever they change in the files (a fingerprint of each in the state file) and deploys only the services that read them: before, the guide said `up` again would set new vendor keys, but the finished `secrets` step was skipped. To confirm on a live deploy: that an apply which changes the kit's variables deploys it (`up` deploys it itself after 90 s if not), and that an apply without the email removes it from the kit.
- The Voice UI (Yuri, 11 December 2026: "How do I see UI for the voice?"; then, on a card, "Yes, on a domain I own"; then "Make sure you are adopting existing DevresponseKit side apps for this"). The UI is `app-voice` deployed as it is: devresponseapps' own `app-voice/Dockerfile`, the kit's settings for an Option C side app (kit `docs/integration-satellite-apps.md` §5.2, `ADMIN_TRUSTED_ORIGINS` included), and the kit's "Connecting Voice, step by step" steps 3 and 4 (`COOKIE_DOMAIN` on the kit too; the enterprise app `voice`, audience `devresponse-app:voice`, status available). It reads the kit's session cookie, which no browser lets cover `up.railway.app` (a public suffix), so it needs a domain of the operator's (`DOMAIN`), and the kit moves to `kit.<DOMAIN>` with it: Voice's `KIT_URL` follows (the tokens' `iss`, and where Voice reads the kit's keys), and `VOICE_UI_ORIGIN` is the UI's origin. devresponseapps is private and Railway pulls a private image only on its Pro plan, so Railway builds the UI from GitHub, which needs Railway's GitHub app to reach that repository; the Dockerfile now builds from the repository's root without a BuildKit cache mount (devresponseapps #47), as Railway's builder needs. The deploy command registers the UI in the kit's app catalog through the kit's API (`POST /api/administrator/enterprise-apps`, and `PATCH` when the id exists), calling the kit on its Railway domain with the kit's own origin in `Origin`, which is what the kit's checks read; a 403 while Railway still routes to the kit's previous deployment is tried again for a minute. The kit's handoff signing key (`SSO_HANDOFF_PRIVATE_KEY`, which the kit requires to differ from `API_JWT_PRIVATE_KEY`) is made and kept like every secret. Emptying `DOMAIN` again is refused rather than undone, because an apply can't take the kit back to Railway's domain without breaking its sign-in; `reset` starts over. Railway's CLI 5.70 and later refuses an apply that removes variables unless it carries `--confirm-destructive` (its config runner's destructive-plan guard), which turning the kit's email off or switching its provider needed since #193 and lacked: `up` now passes it on those applies only. To confirm on a live deploy: a custom host made for a service that has never deployed, a GitHub source given by `config apply`, and Railway's GitHub app reaching a private repository of the organization.
- The hosts (Yuri, 11 December 2026: the deployment runs at `auth` and `voice` on `devresponse.com`, and a dev environment at `dev-auth` and `dev-voice`; "Update your code and documentation". His message spelled the domain `devereaponse` and `devreaponse`, read as `devresponse.com`, as everywhere else). The settings now name the kit's host and the UI's, `KIT_HOST` and `UI_HOST`, instead of a `DOMAIN` that the deploy command put `kit.` and `voice.` in front of: dev is `dev-auth.devresponse.com` and `dev-voice.devresponse.com`, production `auth.devresponse.com` and `voice.devresponse.com`. Both hosts must be directly under one domain, which becomes the kit's and the UI's `COOKIE_DOMAIN`, here `.devresponse.com`: every site under `devresponse.com` receives the kit's session cookie, and a dev kit and a production kit on those hosts set a cookie of the same name for the same domain, so one browser is signed in to only one of them at a time (the guide says to give dev a browser profile of its own; the kit has no setting for its cookie's name). The kit's app catalog now allows the UI's host alone (`SSO_ALLOWED_ORIGIN_SUFFIXES` is `UI_HOST`, which the kit matches as that host or a host under it), not every host of the domain. A non-empty `DOMAIN` is refused, with the two lines to set; a state file written while `DOMAIN` named the hosts is read as `kit.<DOMAIN>` and `voice.<DOMAIN>`, so `up` moves such a deployment as it does for any change of hosts. Production's Voice API, at `voice.devresponse.com` until then, moves to `api.voice.devresponse.com`, inside Voice's own zone (Yuri, 11 December 2026, on a card; Q5, amended).
