# Runbook: infrastructure

Deploys, promotion, backups, the restore to a chosen minute with the deletion replay, and the drill (design 4.4, 7.7, 9.3, NF-17). Commands run from the repository's root on the operator's own computer, with the Railway CLI, `wrangler`, `rclone`, `gpg`, octoDNS, Bun or Node 24. **No key goes into GitHub, a file or a chat**: Railway's secret store, the operator's shell or password manager only (AGENTS.md, "Where keys live").

Names: environments `staging` and `production`; services `postgres`, `edge`, `runner`, `parser`, `chat`; buckets `voice-files-<env>`, `voice-backups-<env>`, `voice-deletion-log-<env>`.

The prototype, DevResponse Kit and Voice in one Railway project for demos, has its own guide: [docs/deployment/railway-prototype.md](../docs/deployment/railway-prototype.md). Nothing in it applies to staging or production.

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
2. **Backup key.** On your computer, one key pair for each environment: `gpg --quick-gen-key 'Voice backups <env>' rsa3072 sign never`, giving it a passphrase when gpg asks, then an encryption subkey (`gpg --quick-add-key <fingerprint> rsa3072 encr never`). Export the public key for Railway (`gpg --armor --export <fingerprint>`; naming the key matters once both environments' keys are on the computer) and the private key (`gpg --armor --export-secret-keys <fingerprint>`), and keep the private key and its passphrase offline with the KMS key material (QUESTIONS.md Q4). Without both no backup can be read.
3. **Image access (once, Yuri).** CI publishes the app image to `ghcr.io/devresponse/devresponsevoice`. The package came out public with the first publish on 9 December 2026 (a pull of `main-bun` without signing in works), so there is nothing to change: check it once in GitHub, on the `devresponse` account's profile (a user account, not an organization), the **Packages** tab, `devresponsevoice`, which shows **Public**. Keep it public: the code is public already, so the image shows nothing new, and Railway follows only public images: it doesn't auto-update an image from a private registry ([docs](https://docs.railway.com/deployments/image-auto-updates)). If it must ever be private, make a GitHub token with `read:packages` only, put it in Railway alone (each app service, **Settings**, **Source**, registry credentials), and know that staging then no longer follows `main-bun` on its own: redeploy it by hand after a merge (QUESTIONS.md Q13).
4. **Railway project.** Create the project with environments `staging` and `production`, and connect Railway's GitHub app to `devresponse/devresponsevoice` for Postgres's build (its own connection: no Railway token in GitHub). The CLI runs the file with Node 24 and reads every package's `env.ts`, so run it from a checkout of `main` with `bun install` done. Then:
   ```sh
   railway link            # the project, environment staging
   railway config plan --file infra/railway/project.ts
   railway config apply --file infra/railway/project.ts
   ```
   For production, link it and add `PROMOTE_IMAGE` and `POSTGRES_COMMIT` (see "Promote"). The plan must show production's app services on an image digest with auto-updates off, and `postgres` with no branch (QUESTIONS.md Q3). Read every plan against "Reading a plan" below before you apply it.
5. **Variables Railway keeps.** On `postgres`: `POSTGRES_PASSWORD` and `VOICE_DB_PASSWORD` (long random values; make them sealed), `AWS_ENDPOINT` (`https://<account>.r2.cloudflarestorage.com`), `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (the backups token), `WALG_PGP_KEY` (the **public** key), and `VOICE_VOLUME_BYTES`, the size of the `postgres-data` volume in bytes, as Railway shows it in GB times 1,000,000,000 (50 GB is `50000000000`; set it again whenever the volume grows). On `edge`, `runner` and `chat`: the values in "The app services' variables" below; the parser needs none.
6. **Domains.** On `edge`, add the custom domain `staging.voice.devresponse.com` (staging) or `api.voice.devresponse.com` (production; the zone's apex, `voice.devresponse.com`, is the Voice UI's, QUESTIONS.md Q5); on `chat`, `chat.staging.voice.devresponse.com` or `chat.voice.devresponse.com`. Put the targets and verification records Railway shows into `infra/dns/zones/voice.devresponse.com.yaml` through a pull request, replacing the `.invalid` placeholders (and the list in `test/files.test.ts`). Delegate `voice.devresponse.com` from `devresponse.com` with the NS records Cloudflare gives. Then, with a zone-scoped `CLOUDFLARE_TOKEN` in your shell, from `infra/dns` (octoDNS reads `./zones` from where it runs): `octodns-sync --config-file=config.yaml` (prints the plan), then again with `--doit`.
7. **Check.** Postgres's log shows `voice-backup: base backup done`; `wal-g backup-list` in its shell lists one. That first backup usually comes before the first migration, so its report of the `backups` switch fails and is logged (`could not report the backups switch`); once the edge has migrated, `rm /var/lib/postgresql/voice/last-backup` in the postgres shell takes a round within 10 minutes and the switch reports (see "Alert" under "Backups"). The edge answers `https://<domain>/healthz`. Deploy staging twice and check in the runner's deployment that the old copy stays up during its draining time (1,860 s; QUESTIONS.md Q6). Then run the drill below on staging.

## The app services' variables

The file names every variable a package declares for a role (its `env.ts`), so `railway config apply` creates each one on the service, empty until a person sets it, and never deletes one that is set (QUESTIONS.md Q11). The file sets these itself: `ROLE`, `PORT` and `NODE_ENV` on every app service, and `DATABASE_URL` and `PARSER_URL` (the parser's private address) on the edge and the runner. The image sets `VOICE_VERSION`. The parser reads only `ROLE`, `PORT`, `NODE_ENV`, `VOICE_VERSION` and `LOG_LEVEL`: it holds no key (7.7). The edge and the runner read the same variables, apart from `RUNNER_CLIENT_DELEGATION`, which only the runner reads, so set each value on both, and seal every secret. A value in the wrong form stops the role at start with "invalid configuration", naming the variable (apps/server runbook). Each environment gets its own values from its own vendor accounts, unless a row says otherwise.

### Before the first deploy

The edge and the runner don't start without these.

| Variable | What to set |
| --- | --- |
| `CALL_TOKEN_KEYS` | A kid such as `2026-12`, a colon, then a new secret from `openssl rand -base64 32`, a different one in each environment (docs/briefs/QUESTIONS.md Q39, decided 9 December 2026). Rotation: packages/api-kit runbook, "Rotating the call token keys". |
| `DO_NOT_CALL_HMAC_KEYS` | The same form, with a secret of its own. Keep every key as long as entries made under it are kept, or those numbers can't be found on the list again (modules/calls/consent runbook, "Rotating the do-not-call key"; docs/briefs/QUESTIONS.md Q39). |
| `KIT_URL` | DevResponse Kit's public origin, which is also the `iss` of its tokens (kit `docs/configuration.md`, "Connecting Voice, step by step", step 2): the one kit's in both environments until staging has a kit of its own (below, "One kit, then a kit for staging"). |
| `KMS_KEY_ID` | The ARN of the AWS KMS key, or of its alias, that wraps organization keys: a symmetric key in `ca-central-1` with our own key material, escrowed offline (7.5; modules/ops/credentials runbook, "KMS"). Staging needs one too: the local key wrapper refuses to start where `NODE_ENV` is `production`, which the file sets everywhere. |
| `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET` | From the environment's own OpenAI project: an API key of that project, the project's ID (`proj_…`), and the `whsec_` secret of the project's webhook, whose URL is `https://<edge domain>/hooks/openai/env_openai` (modules/ops/credentials runbook, "The operator's own keys"). Each environment needs its own project, since a project sends every incoming call to its webhook. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN` | From the environment's own Twilio account or subaccount: its `AC…` SID, an API key made in it (`SK…` and its secret), and its auth token, which checks Twilio's webhook signatures. Each environment needs its own account, since the safety net keeps one Function and one map per account under fixed names (apps/server QUESTIONS.md Q12). |

### Before Check 1 on staging

The roles start without these, but the part named fails until they are set.

| Variable | What to set |
| --- | --- |
| `VOICE_PUBLIC_ORIGIN` | `https://staging.voice.devresponse.com`, or `https://api.voice.devresponse.com` in production: the edge's domain (step 6), with no path or trailing slash. Vendors send webhooks there and engines reach the tools there; buying a number refuses without it. The kit's own `VOICE_PUBLIC_ORIGIN` names the same origin. |
| `VOICE_PLATFORM_TRUNK_NAME` | `voice-staging`, or `voice-production` in production. The runner makes the operator's trunk at the carrier under that name within a minute, which buying a number needs (apps/server runbook, "Buying a number answers 503, or the runner logs "platform trunk: ...""). |
| `VOICE_OPERATOR_ORG_ID` | The kit ID of DevResponse's own organization, the same UUID as the kit's `VOICE_OPERATOR_ORG_ID`. The operator keys count only on its tokens, so `/v1/ops` refuses everyone without it. |
| `KIT_PLATFORM_CLIENT_ID`, `KIT_PLATFORM_CLIENT_SECRET` | The platform client the kit shows once when it is registered (kit `docs/configuration.md`, "Connecting Voice, step by step", step 5). The organization sync and the people lookups behind staff emails use it (modules/core/org-api runbook). The kit allows one active platform client, so until staging has a kit of its own (below), staging holds it and production waits. |
| `KIT_PLANS_CLIENT_ID`, `KIT_PLANS_CLIENT_SECRET` | A client of its own that holds only `platform.plans.write` (kit `docs/configuration.md`, "Letting Voice's billing say which plan an organization is on"): billing tells the kit each organization's tier with it. Without it the kit isn't told, and Voice enforces the tiers all the same. |
| `VOICE_PRODUCT_ORG_IDS` | Unset until AlloPages is connected. The kit IDs of the organizations of other DevResponse products, separated by commas: their servers may open a Voice account for a business they verified (`PUT /v1/orgs/{id}/enrolment`), with `voice.enrolments.manage` on the product's client. Unset, nobody may (modules/core/org-api runbook). |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_TAX` | Payments' live adapter, Stripe: a secret or restricted key (`sk_test_…` on staging, `sk_live_…` in production only), the `whsec_…` signing secret of the webhook endpoint `https://<the edge>/hooks/billing/stripe`, and `on` once Stripe Tax is set up (packages/adapters/billing-stripe runbook). Without the key nothing can be bought, and trials, gifts and managed plans work all the same. |
| `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`, `AUTHORIZENET_SIGNATURE_KEY`, `AUTHORIZENET_MODE`, `AUTHORIZENET_CURRENCY` | Payments' second adapter, Authorize.net, and unset until there is a merchant account: the account's API login ID and transaction key, the signature key of its webhooks (`https://<the edge>/hooks/billing/authorizenet`), `live` in production only (default `test`, a sandbox account), and the one currency the account takes (default `CAD`; packages/adapters/billing-authorizenet runbook). An operator moves new purchases to it. |
| `BILLING_TAX_RATES` | The sales tax Voice adds itself at a payment provider that adds none (Authorize.net), in percent by province: `CA-ON=13,CA-QC=14.975,…`, all 13 provinces and territories or none. The accountant gives the rates (modules/billing/service runbook). Unset: no tax is added there. |
| `BILLING_UNIT_COSTS` | What a minute, a text, an AI reply, an email, a phone number and a payment cost us, in cents of CAD: `GET /v1/ops/billing/margins` works with it (modules/billing/service runbook, "See what each organization brings and costs"). Ours to know, so never in the repository. Unset: that call answers 503. |
| `VOICE_UI_ORIGIN` | The Voice UI's origin, once `app-voice` is deployed: a browser origin the API allows (10.8). |
| `API_BROWSER_ORIGINS` | Unset. Other products' sites that call `/v1` from their own pages, separated by commas, such as `https://www.allopages.com`. The text chat's widget doesn't need it. |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | The Cloudflare account ID, `voice-files-<env>`, and an R2 token with Object Read & Write on that bucket only (step 1): uploads, documents, greetings and recordings. |
| `R2_ENDPOINT` | Leave it unset here. Only for a developer's computer: the origin of an S3-compatible store that stands in for R2 (packages/adapters/storage-r2 README). |
| `R2_DELETION_LOG_BUCKET`, `R2_DELETION_LOG_ACCESS_KEY_ID`, `R2_DELETION_LOG_SECRET_ACCESS_KEY` | `voice-deletion-log-<env>` and a second token with Object Read & Write on that bucket only (step 1): the deletion log a restore replays. |
| `RESEND_API_KEY`, `RESEND_FROM` | Email's live adapter, Resend: an API key with Sending access (for all domains, once organizations send from domains of their own), and a sender on that domain once Resend shows it as verified, such as `DevResponse <alerts@voice.devresponse.com>`. An organization's own mailboxes also need their domain verified in Resend and listed in `EMAIL_SENDING_DOMAINS` (modules/email/service runbook). |
| `KMS_AWS_ACCESS_KEY_ID`, `KMS_AWS_SECRET_ACCESS_KEY`, `KMS_REGION` | The access key of an IAM user allowed only `kms:Encrypt` and `kms:Decrypt` on that key, since Railway has no AWS role to take. The region defaults to `ca-central-1`. |
| `OBSERVABILITY_PAGE_EMAILS`, `OBSERVABILITY_DIGEST_EMAILS` | Where pages and the daily digest go, comma separated: for the pilot, Yuri's own address in both, on staging and production (modules/ops/observability QUESTIONS.md Q5, decided 9 December 2026). Unset, pages and the digest are off (modules/ops/observability runbook). |

### Before production takes calls

Email (one of its two is enough) and LLM jobs have their fallbacks Ready from phase 1 (7.4), and production pages a person. Set these on staging first, so each switch is tried there.

| Variable | What to set |
| --- | --- |
| `SES_FROM`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_REGION`, `SES_CONFIGURATION_SET` | Email's first fallback, Amazon SES: a sender on a verified SES identity, such as `DevResponse <alerts@voice.devresponse.com>`, and the access key of an IAM user allowed only `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity`. The region defaults to `ca-central-1`; the configuration set is optional. An account still in SES's sandbox sends only to verified addresses, which is enough for staging; production needs SES's production access. |
| `POSTMARK_SERVER_TOKEN`, `POSTMARK_FROM`, `POSTMARK_MESSAGE_STREAM` | Email's second fallback: the Server API token of the Postmark server that sends, and a sender on a confirmed signature or domain. The stream defaults to `outbound`. |
| `EMAIL_INBOUND_SECRET` | The secret the receiving mail service sends with each mail it posts to `/hooks/email/{routeToken}` (`Authorization: Bearer …`), from `openssl rand -base64 32`, a different one in each environment. Unset, the email channel takes no mail in (modules/email/service runbook). |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_TEXT_MODEL`, `ANTHROPIC_CHAT_MODEL` | The fallback of the LLM jobs and of text chat answers: the platform's Anthropic key. Both models default to `claude-haiku-5-5`. |
| `OBSERVABILITY_PROBE_ORG_ID`, `OBSERVABILITY_PROBE_FROM`, `OBSERVABILITY_PROBE_TO`, `OBSERVABILITY_PROBE_PASSPHRASE` | The probe calls, a real call every 5 minutes to a test organization, counted in the SLOs during the pilot (docs/briefs/QUESTIONS.md Q35); with any one unset they are off (modules/ops/observability runbook, "Probe calls and API checks"). |
| `OBSERVABILITY_HEARTBEAT_URL` | The paging tool's heartbeat address. Before production, Yuri chooses a paging tool that takes email and checks a heartbeat (modules/ops/observability QUESTIONS.md Q5); its email address then goes into `OBSERVABILITY_PAGE_EMAILS`. |

### Later

| Variable | What to set |
| --- | --- |
| `COHERE_API_KEY`, `VOYAGE_API_KEY` | The embeddings' fallbacks, Coded in phase 1 (7.4): a key when one is made Ready. |
| `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Storage's fallback, Coded in phase 1: the AWS bucket and an IAM user limited to it. The region defaults to `ca-central-1`. |
| `ULTRAVOX_API_KEY`, `ULTRAVOX_WEBHOOK_SECRET`, `ELEVENLABS_API_KEY`, `ELEVENLABS_WEBHOOK_SECRET`, `TELNYX_API_KEY`, `TELNYX_WEBHOOK_SECRET` | The phase 3 voice engines and carrier, once their adapters are Ready. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Export to a monitoring provider, if one is used: Voice keeps its own metric store either way (modules/ops/observability runbook, "The OTLP export"). |

### Leave as they are

The file or the image sets the first ones; the others' defaults are the design's, or a reading in the package named.

| Variable | Why |
| --- | --- |
| `ROLE`, `PORT`, `NODE_ENV`, `DATABASE_URL`, `PARSER_URL` | The file sets them. |
| `VOICE_VERSION` | The image sets it to the commit it was built from. |
| `LOG_LEVEL` | `info`. |
| `API_RATE_LIMIT_PER_MINUTE`, `API_IDEMPOTENCY_WINDOW_SECONDS`, `API_BODY_LIMIT_BYTES` | packages/api-kit QUESTIONS.md Q1, Q2, Q7. |
| `DATABASE_POOL_MAX`, `JOBS_POOL_MAX`, `JOBS_POLL_INTERVAL_MS`, `JOBS_STOP_TIMEOUT_MS` | 10 and 4 connections a process, a 2-second poll, a 30-second stop. Before raising a pool or adding copies, read "Connections" below. |
| `DATABASE_POOL_WAIT_MS` | 5 seconds: how long work waits for a free connection before the API answers 503 with `Retry-After`. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | Unset: a statement may run 30 seconds on the edge and the chat, 10 minutes on the runner. |
| `DATABASE_DIRECT_URL`, `DATABASE_MIGRATE_URL` | Unset. Only for PgBouncer (packages/db runbook, "Behind PgBouncer"). |
| `KMS_TIMEOUT_MS` | 5 seconds. |
| `CREDENTIALS_KEY_WRAPPER`, `CREDENTIALS_LOCAL_KEY` | `kms`. The local wrapper is for development and tests only, and refuses to start here. |
| `OPENAI_TEXT_MODEL`, `OPENAI_TEXT_REASONING_EFFORT` | `gpt-6-luna`, with no reasoning. |
| `OPENAI_CHAT_MODEL`, `OPENAI_CHAT_REASONING_EFFORT` | The model of text chat answers (design 21.1): `gpt-6.2-sol`, with reasoning effort `low`. |
| `CHAT_ON_EDGE` | On: the edge serves the text chat too. Set `false` on `edge` once the `chat` service answers on its own domain and every website's script tag names that domain (QUESTIONS.md Q16). |
| `CHAT_CLIENT_IP_HEADER` | `x-real-ip`, which Railway's proxy sets: the visitor's address, for the text chat's limits. |
| `QR_PUBLIC_ORIGIN` | Unset: `VOICE_PUBLIC_ORIGIN`. The origin printed in QR codes (design 22.1). Codes on paper keep the one they were printed with, so set it before the first and keep every one ever used answering (modules/qr/service runbook). |
| `QR_CLIENT_IP_HEADER` | `x-real-ip`, as `CHAT_CLIENT_IP_HEADER`: for the limit on scans. |
| `CHAT_WIDGET_DIR` | Unset: the image has the built widget in its default folder. |
| `CHAT_HUMAN_CHECK_URL`, `CHAT_HUMAN_CHECK_SITE_KEY`, `CHAT_HUMAN_CHECK_SCRIPT_URL`, `CHAT_HUMAN_CHECK_OBJECT`, `CHAT_HUMAN_CHECK_SECRET` | Off. All five turn on a human check before a text chat starts (modules/chat/service runbook). |
| `EMAIL_SENDING_DOMAINS` | The domains the email vendors may send from, comma separated, such as `mail.devresponse.com`. Unset: every organization's mail goes from the email adapter's own sender with Reply-To its mailbox (modules/email/service runbook). |
| `RUNNER_CLIENT_DELEGATION` | Off: tools go through Responses delegation unless phase 0 measures client delegation at least 300 ms faster (4.3; 20.1 row 10). |
| `OBSERVABILITY_SWITCHES_OFF` | Only where nothing archives, such as a developer's computer: on Railway, Postgres archives. |

### One kit, then a kit for staging

DevResponse Kit has one deployment, on its production database, so for now staging uses it, as the kit's own guide has it:

- `KIT_URL` and `VOICE_OPERATOR_ORG_ID` are the kit's, and staging holds the platform client: the kit allows one active platform client, and it reads every organization's people.
- The kit mints Voice tokens for one Voice origin, its own `VOICE_PUBLIC_ORIGIN`: set it to staging's. Every Voice token carries the same audience, `devresponse-voice` (10.4), so another environment on the same kit would accept a token minted for staging.
- Staging reads the real people and organizations, so give it only test organizations.

Before production takes calls, staging gets a kit of its own (Yuri, 9 December 2026; apps/server QUESTIONS.md Q13). It needs no code change in either repository:

1. **The staging kit.** Deploy the kit a second time, with its own database, on a domain outside the production kit's `COOKIE_DOMAIN`, since the kit's session cookie goes to every host under that domain (kit `docs/configuration.md`). The staging Voice UI is a satellite of this kit, on the same domain. Follow the kit's "Connecting Voice, step by step" there: its own operator organization, `VOICE_PUBLIC_ORIGIN` naming staging, and a platform client of its own.
2. **Staging.** Set staging's `KIT_URL`, `VOICE_OPERATOR_ORG_ID`, `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET` to the staging kit's, and make the test organizations again in it.
3. **The production kit.** Set its `VOICE_PUBLIC_ORIGIN` to production's, revoke the platform client staging held, register production's, and set production's variables from it.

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
- **The release that brings billing** (migrations `20261230120000` and later), once in each environment that has organizations already. It holds everybody to a tier from its first minute, and tells nobody:
  1. Before it, put our own organizations on a managed plan: DevResponse's, AlloPages' and each other product's (modules/billing/service runbook, "Put an organization on a managed plan, or end it"). The version before it has the same route. Without one, `POST /v1/code-messages` answers 403, and their numbers get a warning and are released after 14 days.
  2. See who else has more than Free gives, with the query below on the environment's database. Agree a managed plan with each, give it a trial (`POST /v1/ops/billing/accounts/{org}/trial`), or tell it before: on Free only the oldest agent answers, webhooks get nothing, mailboxes, texts, own model keys and scheduled calls are off, and 300 credits a month pay for calls and chat together. Nothing is deleted but numbers, after two emails.
     ```sql
     SELECT o.id, o.name, a.state,
            (SELECT count(*) FROM core.agents g WHERE g.org_id = o.id AND g.deleted_at IS NULL) AS agents,
            (SELECT count(*) FROM core.phone_numbers n WHERE n.org_id = o.id AND n.released_at IS NULL) AS numbers,
            (SELECT count(*) FROM webhooks.endpoints w WHERE w.org_id = o.id AND w.enabled) AS webhooks,
            (SELECT count(*) FROM email.mailboxes m WHERE m.org_id = o.id AND m.disabled_at IS NULL) AS mailboxes,
            (SELECT string_agg(c.vendor, ', ') FROM ops.credentials c
              WHERE c.org_id = o.id AND c.superseded_at IS NULL AND c.removed_at IS NULL) AS own_keys
       FROM core.orgs o LEFT JOIN billing.accounts a ON a.org_id = o.id
      WHERE coalesce(a.state, 'free') <> 'managed'
      ORDER BY o.name;
     ```
  3. Deploy it while no call runs. The migrations change how a call's use is recorded, so a runner of the version before can't write down the calls it still finishes, and they are found by the nightly check instead.
  4. After it, `GET /v1/ops/billing/accounts?state=managed` shows each managed plan with the `ai_credits` the migration worked out for it (modules/billing/service QUESTIONS.md Q20). Change the ones that are off.
- **Roll back:** promote the previous digest the same way (Railway, production, the previous deployment's image), or redeploy the previous production deployment in Railway. A migration doesn't roll back: the previous image runs on the newer schema. Its pre-deploy migration refuses, since it doesn't know the newer files, so clear the service's pre-deploy command for the rollback and put it back after.

## Connections

Postgres accepts 250 connections (`VOICE_MAX_CONNECTIONS` on `postgres`, read when it starts). What every copy may open must fit in that beside the copies a deploy replaces, and a runner drains for up to 31 minutes, long enough for a second deploy:

| Service | Copies | Each: work + jobs + LISTEN | Together | Generations at once | Most |
| --- | --- | --- | --- | --- | --- |
| `edge` | 2 | 10 + 4 + 1 | 30 | 2 | 60 |
| `runner` | 2 | 10 + 4 + 2 | 32 | 3 | 96 |
| `chat` | 2 | 5 + 2 + 1 | 16 | 2 | 32 |
| All | | | | | 188 |

A third deploy within 31 minutes, while long calls hold the runners of the first two, adds 32 more; that still fits.

`infra/test/topology.test.ts` fails a change to `src/topology.ts` that passes 230, which keeps 20 for superusers, the migrations, the backup loop and a person. It can't see a pool size set by hand in Railway. To run more copies, in this order: raise `VOICE_MAX_CONNECTIONS` (a restart of `postgres`, so a planned minute of downtime, and roughly 5 to 10 MB of memory for each connection in use), and past about 400 put PgBouncer in front (packages/db runbook, "Behind PgBouncer").

A shared Postgres, such as the prototype's, counts everyone's pools: AUTH and the Voice UI open up to 10 a copy each.

**How to see it:** `SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2 ORDER BY 3 DESC`. **When it is full,** the API answers 503 with `Retry-After`, and the log says `timeout exceeded when trying to connect` or `too many clients already`.

## Backups (4.4, 7.7)

- WAL ships to `s3://voice-backups-<env>/walg` when a segment fills and at least every 60 s, so at most about a minute is lost (NF-17). A base backup runs daily; after each, `wal-g delete before FIND_FULL <30 days ago> --confirm` removes what no minute of the last 30 days needs.
- Check: in the postgres service's shell, `wal-g backup-list --detail`. The newest base backup is under a day old and the oldest a little over 30 days. The `backups` switch below watches the same list every day.
- Legal hold: `wal-g backup-mark <backup>` makes one permanent; write down why and until when, and `wal-g backup-mark -i <backup>` when the hold ends. A backup under a hold is left out of the `backups` switch's age, so a hold doesn't page.

### Alert: the `backups` dead man's switch (13.4)

After each daily base backup **and** its `wal-g delete` both succeed, the loop reports the age of the oldest base backup kept, counted from its start and leaving out legal holds, to `ops.dead_mans_switches` in the voice database (`postgres/voice-backups-switch.sql`), and logs `voice-backup: reported the backups switch: the oldest base backup kept is <ms> ms old`. W1-OPS pages when no report came for **26 hours**, or a report's age passes **32 days** (contracts `DEAD_MANS_SWITCHES.backups`; QUESTIONS.md Q14). The newest report, in the postgres service's shell:

```sh
psql -U postgres -d voice -c "SELECT age_ms / 86400000.0 AS days, reported_at FROM ops.dead_mans_switches WHERE name = 'backups'"
```

- **No report for 26 hours.** Read the last `voice-backup:` lines in `postgres`'s log; the error just above each says why.
  - `base backup failed` or `retention failed`: usually the R2 token, the bucket's lock or the network. Fix it, then take a round now: `rm /var/lib/postgresql/voice/last-backup` in the postgres shell; the loop backs up within 10 minutes, deletes and reports.
  - `could not report the backups switch`: the backup and the delete worked, the report didn't. On a new server before its first migration this is expected: the function doesn't exist yet. Otherwise check the function is there (`psql -U postgres -d voice -c '\df ops.report_switch'`) and the database accepts writes, then take a round as above.
  - No `voice-backup:` line for a day: the loop isn't running. Redeploy `postgres`; the loop starts with the server. WAL archiving is watched apart from this, by the `wal_archive` switch.
- **Age past 32 days.** The deletes run but keep a backup they shouldn't: `wal-g backup-list --detail` shows which. If it is held on purpose, mark it permanent (above) and write down why. Otherwise read the delete's output in the log, and ask the integrator before deleting anything by hand: only `wal-g delete` may delete, and the bucket's lock refuses anything younger than 30 days.

## The database is full (13.4)

**Page:** `volume:postgres`, while the volume holds 80% of its size or more. The backup loop measures what the volume holds every 10 minutes (`du` of `/var/lib/postgresql`) and reports it with `VOICE_VOLUME_BYTES` (`ops.volume_reports`; docs/briefs/QUESTIONS.md Q44); W1-OPS's evaluator pages from the newest report. With `VOICE_VOLUME_BYTES` unset, or no report for an hour, nothing pages and the daily digest says why: `voice-backup: could not report what the volume holds` in Postgres's log says the loop couldn't send one. Railway's own count can run ahead of `du`'s (First checks, 1): if its metrics show more than the reports do, set `VOICE_VOLUME_BYTES` lower by the difference, so the page still comes at 80% of what Railway counts. The likeliest cause pages first, as `switch:wal_archive`. Once Postgres is down Voice can't page (its evaluator needs the database), so the paging tool's heartbeat check pages instead ([heartbeat-quiet.md](../docs/runbooks/heartbeat-quiet.md)). Railway's own warning and monitor are under "First checks" and "Afterwards". Design 13.4.

Everything Postgres writes is on the `postgres-data` volume, mounted at `/var/lib/postgresql` on `postgres`: the data with its WAL (`18/docker`, with `pg_wal` inside) and the backup loop's marker (`voice/`). The backups are in R2, not on the volume. `infra/railway/project.ts` gives the volume no size, so it has Railway's default (5 GB on Hobby, 50 GB on Pro) until someone grows it.

**What fills it, and what stops first.** Checked by filling a volume under this image:

- **WAL archiving fails**, the likeliest cause. Postgres keeps every WAL file until `wal-g wal-push` has archived it, and `archive_timeout` starts a new 16 MB file at least every minute while anything writes, which Voice does every minute. So `pg_wal` grows by at least 16 MB a minute: about 1 GB an hour and 23 GB a day, which fills a 5 GB volume in hours and a 50 GB one in two days or less. The `wal_archive` switch pages after 5 minutes ([dead-mans-switches.md, "WAL archive"](../docs/runbooks/dead-mans-switches.md#wal-archive)); fixed then, nothing fills.
- **The data grows.** Archiving goes on while the volume fills, and `volume:postgres` pages at 80% of it, as long as `VOICE_VOLUME_BYTES` is set.
- **Then writes stop.** A statement that needs a new page fails with `could not extend file … No space left on device`, and as soon as Postgres can't make a new WAL file it stops: `PANIC: could not write to file "pg_wal/xlogtemp.…": No space left on device`. In the check it stopped with about 10 MB still free, because a WAL file takes 16 MB. Railway restarts it (its restart policy is `ALWAYS`), and every restart fails the same way (`FATAL: could not write to file "pg_wal/xlogtemp.…"`), because recovery itself needs room. Nothing committed is lost: in the check, every committed row was there once the volume was grown.
- **While Postgres is down,** everything that needs it stops: the API, the jobs, WAL archiving and every switch's report.

**What callers notice.** Nothing while the volume fills. Once writes fail, so does anything that writes, from API requests to calls. Once Postgres is down, new calls get the carrier's safety net instead of the agent ([safety-net-took-calls.md](../docs/runbooks/safety-net-took-calls.md)), and staff can't use the Voice screens.

**First checks**, cheapest first:

1. **The volume's use and growth** (in Railway: a human step, Yuri). The `postgres` service's **Metrics** tab shows its disk use over up to 30 days; from your computer, `railway metrics --service postgres --environment <env> --volume --since 7d`. The room left divided by the growth per day is the days left. Railway counts the blocks its storage has allocated, which can be more than `df` shows: writes fail when that count reaches the size, even while `df` shows room, and only a resize adds room ([Railway's answer](https://station.railway.com/questions/volume-almost-full-warning-despite-1-di-ab090afc)). Railway's own **Volume is almost full** warning follows the same count.
2. **Where the room goes.** In `postgres`'s shell (`railway ssh --service postgres --environment <env>`), run `df -h /var/lib/postgresql`, then in `psql -U postgres -d voice`:
   ```sql
   SELECT pg_size_pretty(pg_database_size('voice')) AS database,
          (SELECT pg_size_pretty(sum(size)) FROM pg_ls_waldir()) AS wal,
          (SELECT count(*) FROM pg_ls_archive_statusdir() WHERE name LIKE '%.ready') AS wal_files_waiting,
          (SELECT pg_size_pretty(coalesce(sum(size), 0)) FROM pg_ls_tmpdir()) AS temp_files;
   SELECT last_archived_time, failed_count, last_failed_time FROM pg_stat_archiver;
   ```
   Normally WAL stays under about 1 GB (Postgres's default `max_wal_size`), with a file or two waiting. More than that, with `failed_count` rising, means archiving is the cause: WAL-G's error is in `postgres`'s log just before each `archive command failed` line. Large temp files belong to a query still running: `pg_stat_activity` shows it, and `SELECT pg_cancel_backend(<pid>)` stops it and removes its files.
3. **The largest tables and indexes.** A table's size includes its TOAST data but not its indexes, which are listed apart:
   ```sql
   SELECT n.nspname || '.' || c.relname AS relation,
          CASE c.relkind WHEN 'i' THEN 'index' ELSE 'table' END AS kind,
          pg_size_pretty(CASE c.relkind WHEN 'i' THEN pg_relation_size(c.oid) ELSE pg_table_size(c.oid) END) AS size
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'm', 'i') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY CASE c.relkind WHEN 'i' THEN pg_relation_size(c.oid) ELSE pg_table_size(c.oid) END DESC
    LIMIT 20;
   ```
   Run it again a day later to see which grow, and match them against the jobs under "What deleting frees".
4. **Dead rows,** which a vacuum turns into room the table can reuse:
   ```sql
   SELECT schemaname || '.' || relname AS relation, n_live_tup, n_dead_tup, last_autovacuum, last_vacuum
     FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;
   ```

**The fix.** Only a bigger volume adds room: purges and vacuums make room inside the tables, not on the volume (see "What deleting frees" below).

- **Grow the volume** (in Railway: a human step, Yuri). Click the `postgres-data` volume, choose **Live Resize** and follow the prompts ([docs](https://docs.railway.com/volumes)). Railway grows it while `postgres` runs, with no restart; a volume that is already full is resized offline instead, which restarts `postgres` for a moment. A volume never shrinks, and Railway bills the storage used, not the size ([reference](https://docs.railway.com/volumes/reference)), so grow it generously: at least a month of growth, plus room for WAL to wait through an archive outage (about 1 GB an hour). Pro grows a volume up to 1 TB on its own; more needs Enterprise. `infra/railway/project.ts` names no size (`volume('postgres-data')`), so applying it has no size to put back. If a plan ever shows a change to the volume, stop ("Reading a plan").
- **Archiving fails:** fix it as [dead-mans-switches.md, "WAL archive"](../docs/runbooks/dead-mans-switches.md#wal-archive) says, usually the R2 token, the bucket or the network, and grow the volume first if it is nearly full. The waiting WAL files are then archived oldest first and removed at the following checkpoints, and no minute is lost to restores.
- **Postgres is down because the volume is full:**
  1. Delete nothing and restore nothing: the data is whole, and Postgres only needs room to recover.
  2. Grow the volume (above). If `postgres` isn't running again a few minutes after the resize, restart it: `railway restart --service postgres --environment <env>`.
  3. Read its log (`railway logs --service postgres --environment <env>`): `redo starts at …`, `redo done at …`, then `database system is ready to accept connections`. After the failed starts, Postgres also logs `database system was interrupted while in recovery` with `HINT: This probably means that some data is corrupted and you will have to use the last backup for recovery.` That is its standard hint after an interrupted recovery, not a finding: in the check, every committed row was there. Restore ("Restore to a chosen minute") only if it still won't start with room to spare.
  4. Archiving starts again on its own, oldest WAL first. If `GET /v1/ops/health` doesn't answer, or lacks a copy, within a few minutes, restart that service: `railway restart --service edge --environment <env>`, or `runner`. A copy can exit while the database is down, fails again at each start until the database is back ([apps/server runbook](../apps/server/runbook.md#the-edge-or-the-runner-exits-at-start-with-a-database-error)), and Railway restarts it only a limited number of times (`ON_FAILURE`, 10 by default).
- **The data grew:** grow the volume, then check that the jobs below ran.

**What deleting frees.** These jobs delete from the database. None can be started early: a run that failed shows in `GET /v1/ops/jobs?status=failed`, and `POST /v1/ops/jobs/{id}/retry` runs it again. Their lines in the runner's log, such as `retention purge done`, count what each deleted.

| Job | When (UTC) | Deletes |
| --- | --- | --- |
| `retention.purge` | 03:17 daily | Each organization's call turns (`calls.turns`) and summaries past its transcript retention, and recordings past its recording retention (the files, and the key on the row); `billing.usage` older than 7 years |
| `calls.messages_retention` | 03:27 daily | Messages (calls' callback requests, safety-net voicemails with no recording kept, chat hand-offs) and proof words past each organization's transcript retention |
| `calls.code_messages_purge` | 03:31 daily | One-time codes sent for a system outside Voice, after 30 days |
| `safety_net.purge` | 03:37 daily | Safety-net voicemail recordings past each organization's recording retention (the files, and the key on the row; the message stays) |
| `orgs.purge_sweep`, then `orgs.purge` | 03:47 daily | Every row of an organization whose retention has ended since the kit deleted it |
| `consent.do_not_call_purge` | 03:53 daily | Do-not-call entries (`calls.do_not_call`) past their `expires_at`, 1,000 per transaction |
| `chat.retention` | 04:07 daily | Text chats (`chat.conversations`) 90 days after their last message, those with no message after a day, and deleted widgets with none left |
| `knowledge.drift` | 04:13 daily | Unanswered questions (`knowledge.unanswered_questions`) past each organization's transcript retention |
| `knowledge.deletion_sweep` | hourly at :23 | Nothing itself: it sends each document deletion still running again, and that deletes the document's chunks and vectors |
| `events.purge` | every 10 minutes | Events older than 24 hours, and finished webhook deliveries older than 30 days |
| `observability.purge_requests` | every 10 minutes | The first answers kept for Idempotency-Keys (`ops.request_answers`) after 24 hours, and the rate limits' counts (`ops.request_counts`) once their window ends |
| `observability.roll_up` | hourly at :23 | Rolls metric minutes older than 4 days into hours (`ops.metric_points`), and deletes hours older than 13 months and probe results older than 30 days |
| `uploads.cleanup` | every 15 minutes | Uploads left unattached for 24 hours |
| pg-boss's upkeep | in each runner | Finished jobs older than 7 days (schema `pgboss`; pg-boss's default) |

Tables no job trims by age, such as the knowledge module's tables (`knowledge.*`), grow with what organizations store until they delete it or leave: that growth needs a bigger volume.

Deleted rows don't give room back to the volume: once a vacuum has passed, Postgres reuses it for the same table's new rows. So purges slow the growth; they don't lower the use, and they can't help once the volume is full. Autovacuum runs on its own; after a large purge, `VACUUM (VERBOSE) <table>` makes the room reusable at once. `VACUUM FULL <table>` copies a table to give its room back to the file system, but it blocks the table's reads and writes while it runs, it needs room for the copy, and Railway's count may not go down: use it only for a table that is mostly dead rows, once the volume has room, and with the integrator. A `CHECKPOINT` frees next to nothing. Never delete files under `/var/lib/postgresql/18/docker` (the data, with `pg_wal`) or run `pg_resetwal`: recovery and restores need that WAL.

**Afterwards.** Write down the size and the growth per day. On the Pro plan, a Railway monitor warns before the volume fills (a human step, Yuri, once per environment): in Railway's Observability dashboard, on a widget that shows `postgres`'s disk usage, open the three-dot menu, choose **Add monitor**, and set it at about 80% of the size. It notifies by email and in Railway ([docs](https://docs.railway.com/observability)).

**How to confirm.**

- `df -h /var/lib/postgresql` and Railway's count both show room: weeks of it at the growth per day.
- `pg_stat_archiver` shows `last_archived_time` within the last minute and `failed_count` no longer rising; WAL is back under about 1 GB, with a file or two waiting.
- `SELECT name, age_ms, reported_at FROM ops.dead_mans_switches ORDER BY name` shows each switch reported within its stale time (5 minutes, or 26 hours for `storage_reconciler` and `backups`), and the pages resolve.
- `GET /v1/ops/health` lists the copies and the queues drain (`queue_depth`), the paging tool hears the heartbeat again, and the safety net stops taking calls.

**Who to tell.** If Postgres went down, callers got the safety net: follow the incident steps in [the runbook index](../docs/runbooks/README.md#incidents). If archiving was fixed before anything filled, nobody outside.

## Restore to a chosen minute (7.7 "Restores")

1. **Stop the traffic.** In Railway set `edge` and `runner` to 0 replicas (this pauses the outbox, the jobs and webhook delivery). Leave the old `postgres` running if it still runs: it is the evidence.
2. **Choose the minute**, in UTC, such as `2026-12-09T14:05:00Z`.
3. **Make the restored server.** Add a service `postgres-restored`, from the same repository and `infra/postgres/Dockerfile`, with a new volume at `/var/lib/postgresql` and no domain. Variables: the same as `postgres`, except `RESTORE_TARGET_TIME=<the minute>`, `RESTORE_FROM_PREFIX=s3://voice-backups-<env>/walg`, `WALG_S3_PREFIX=s3://voice-backups-<env>/walg-<date>` (the restored server archives to a new prefix), `WALG_PGP_KEY` the **private** key for now, and `WALG_PGP_KEY_PASSPHRASE` its passphrase. Deploy it.
4. **Wait for the promotion.** Its log shows `voice-restore: fetching base_…`, then Postgres's `recovery stopping before commit …` or `consistent recovery state reached`, and `database system is ready to accept connections`. In its shell, `psql -U postgres -d voice -Atc 'SELECT pg_is_in_recovery()'` prints `f`. A minute before the oldest backup fails with `no base backup … finished before`.
5. **Replace the key.** Set `WALG_PGP_KEY` on `postgres-restored` back to the public key, delete `WALG_PGP_KEY_PASSPHRASE`, and redeploy it; it then takes its first base backup.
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
