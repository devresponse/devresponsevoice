# Deploying the prototype to Railway

The prototype is a whole DevResponse in **one Railway project**: DevResponse Kit, which is sign-in, organizations, people and the admin console, DevResponse Voice, and, on hosts of your own, the Voice UI. One Postgres 18 container holds both databases. It is for demos and for trying the product end to end with test data. It is not staging and not production: those stay as the design and [infra/runbook.md](../../infra/runbook.md) describe them.

A new instance, from a checkout of this repository (the same commands work in PowerShell on Windows):

```sh
bun install                                   # once, at the repository root, and after each pull
bun infra/src/cli.ts prototype init demo      # writes .env.prototype-demo and .env.prototype-demo.secrets
# fill in the two files: the settings, then the secrets (steps 2 and 3 below)
bun infra/src/cli.ts prototype doctor demo    # checks the tools, the two files and the images
bun infra/src/cli.ts prototype up demo        # makes the project and deploys everything
# then add what up prints: DNS records, the bucket's CORS rules, the OpenAI webhook (step 6)
```

[Deploying a new instance](#deploying-a-new-instance) walks through each step, and [Every variable, by service](#every-variable-by-service) lists each variable each service gets, with its value and where it comes from.

## What runs

Every service runs an image CI built, booted and published (`.github/workflows/prototype.yml`), except the Voice UI, which Railway builds itself and which runs only when the settings name its host and the kit's, on a domain of yours ([The Voice UI](#the-voice-ui)).

| Service | Image | What it does |
| --- | --- | --- |
| `postgres` | `ghcr.io/devresponse/devresponsevoice:main-postgres` | Voice's Postgres 18 image (`infra/postgres/`), with a volume at `/var/lib/postgresql`. Its first start makes two databases: `voice`, owned by the role `voice`, and `kit`, owned by the role `kit` (`infra/postgres/initdb/20-kit.sh`). Backups are off. No public domain and no TCP proxy |
| `kit-migrate` | `…:main-kit-migrate` | The kit's build stage. Runs the kit's migrations and seed, which makes the first super admin, then exits. Runs again on every deploy and changes nothing the second time |
| `kit` | `…:main-kit` | The kit's own production Docker image (its `Dockerfile`, stage `runner`): sign-in, the admin console, organizations and the token endpoint Voice trusts. Public |
| `kit-cron` | `…:main-kit` | Calls the kit's two daily jobs at 08:00 UTC: the email outbox drain, then the MCP registration reaper |
| `edge` | `…:main-bun` | Voice's public API, `/v1` and `/v1/ops`, and the vendors' webhooks. Its pre-deploy runs Voice's migrations. Public |
| `runner` | `…:main-bun` | Voice's jobs and calls. Private |
| `parser` | `…:main-bun` | Opens uploaded files. Gets no database URL and no key. Private |
| `voice-ui` | built by Railway from `devresponse/devresponseapps`, `app-voice/Dockerfile` on `main` | Only with `AUTH_HOST` and `UI_HOST` set. The Voice UI, `app-voice`: the kit's side app for Voice (Option C), on the kit's database, sign-in and session, at `https://<UI_HOST>`. Its pages call Voice's API with tokens the kit mints. Public |

Voice's storage, its email and its fallbacks are outside Railway, at Cloudflare, Amazon and the other vendors, and each is optional: the settings turn each on ([Voice's storage](#voices-storage), [Voice's email, alerts and fallbacks](#voices-email-alerts-and-fallbacks)).

### Two databases on one server

The design keeps Voice's data and the kit's data in two databases that never connect to each other (design 6.4, NF-15). The prototype keeps that rule on one server:

- The kit logs in as `kit` and the Voice services as `voice`. Neither role is a superuser, and each database is closed to `PUBLIC`, so `voice` can't connect to `kit` and `kit` can't connect to `voice`. CI checks this on every pull request.
- Voice still reaches people and organizations only through the kit's tokens and its `/api/v1`, over the kit's public origin, exactly as in production.
- The kit's database gets the extensions its migrations expect (`vector`, `pg_trgm`, `pgcrypto`) when it is made, because the `kit` role can't create them.

The only shared things are the server process, its volume and the superuser, whose password stays in Railway and in the secrets file.

## Before you start

Always:

1. **A Railway account** with a workspace where you may make projects. The Hobby plan is enough for one prototype.
2. **The Railway CLI**, version 5.70 or later: `npm install --global @railway/cli@latest` (run it again to update an older one). Sign in with `railway login`, or set `RAILWAY_API_TOKEN` to an account token for a machine without a browser.
3. **This repository and Bun 1.4**, with `bun install` run at its root, and again after each `git pull`. The commands and the definition file import the workspace's packages, which only `bun install` links: without it, a command stops with "The repository's packages aren't installed".
4. **Node 24** on `PATH` (`.node-version`). The Railway CLI runs the definition file with Node's type stripping, so `apply` fails without it.
5. **The images.** CI publishes them from `main` after the prototype check passes.

`doctor` checks all five. Each optional part needs accounts of its own, made for the prototype alone and holding test keys only, never production's:

| For | You need |
| --- | --- |
| The Voice UI | A domain you own and its DNS; Railway's GitHub app, **Railway App**, with access to `devresponse/devresponseapps`; and the Railway account that runs `up` connected to GitHub ([The Voice UI](#the-voice-ui)) |
| Calls | An OpenAI project and a Twilio account or subaccount ([Calls](#calls)) |
| Voice's files and deletions | A Cloudflare account with R2 ([Voice's storage](#voices-storage)) |
| The kit's email | A Resend or Mailgun account, with a domain verified there ([The kit's email](#the-kits-email)) |
| Voice's email, alerts and fallbacks | A Resend account with a verified domain, the same one as the kit's if you like, and optionally Amazon SES, a Postmark server and an Anthropic key ([Voice's email, alerts and fallbacks](#voices-email-alerts-and-fallbacks)) |

Without them every service still starts, and the parts they turn on are off.

**On Windows**, run the commands in PowerShell from the repository root. The deploy command finds the Railway CLI whether npm installed it (`railway.cmd`) or another installer did (`railway.exe`). The secrets file's owner-only mode is a Linux and macOS permission; on Windows, keep the checkout in a folder only you can read.

## Deploying a new instance

### 1. `init`: the two files

`bun infra/src/cli.ts prototype init <name>` writes two files at the repository's root, with every line empty but the project's name. Git ignores both (`.env.*`). `<name>` is short and in lower case, such as `voice1-devresponse`; you can keep several prototypes side by side under different names. `init` refuses a name whose files exist already.

- **`.env.prototype-<name>`**, the settings: no secret goes here, and `doctor` refuses one that does.
- **`.env.prototype-<name>.secrets`**, mode 600: the operator's keys, then every password and key `up` makes. Keep it: it holds the admin's password and the only copy of the kit's platform client secret outside Railway.

Every value reaches Railway through the deploy command alone: settings through the definition file, secrets with `railway variable set --stdin`, so no secret is ever on a command line or in a log. Change the files, not Railway's dashboard ([Changing a setting](#changing-a-setting)).

### 2. The settings

`.env.prototype-<name>`, in the order `init` writes it. Only `ADMIN_EMAIL` is required. A part with several settings is given whole or not at all: `doctor` and `up` refuse a part half given.

| Setting | What it is |
| --- | --- |
| `PROJECT_NAME` | The Railway project's name, `<name>` unless you change it. Short, lower case. Leave it once the project is made |
| `RAILWAY_WORKSPACE` | Optional: the workspace (ID or name) to make the project in. Empty: your default one |
| `ADMIN_EMAIL` | Required: the kit's first super admin, whom the seed makes. Its password is `SEED_ADMIN_PASSWORD` in the secrets file. Leave it once the project is made: the seed runs once, and `up` signs in with it |
| `AUTH_HOST`, `UI_HOST` | Optional, together: the kit's host, where people sign in, and the Voice UI's, both directly under one domain of yours, such as `dev-auth.devresponse.com` and `dev-voice.devresponse.com`. Empty: no Voice UI, and the kit stays on its Railway domain ([The Voice UI](#the-voice-ui)) |
| `EMAIL_PROVIDER`, `EMAIL_FROM` | Optional: the kit's email, `resend` or `mailgun`, and its sender on a domain verified with the provider. Empty: the kit keeps each email in its outbox and sends none ([The kit's email](#the-kits-email)) |
| `MAILGUN_DOMAIN`, `MAILGUN_BASE_URL` | Mailgun only: the sending domain, and `https://api.eu.mailgun.net` for an account in Mailgun's EU region |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_DELETION_LOG_BUCKET` | Optional, with their four tokens in the secrets file: Voice's storage, the Cloudflare account's ID and two buckets, the files' and the deletion log's. Empty: uploads, documents, greetings and recordings fail, and so does every deletion ([Voice's storage](#voices-storage)) |
| `RESEND_FROM` | Optional, with `RESEND_API_KEY` in the secrets file: Voice's email, its sender on a domain verified in Resend. Empty: Voice's own emails fail ([Voice's email, alerts and fallbacks](#voices-email-alerts-and-fallbacks)) |
| `SES_FROM`, `SES_REGION`, `SES_CONFIGURATION_SET` | Optional, with SES's key in the secrets file: a fallback of Voice's email, its sender, the region (default `ca-central-1`) and an optional configuration set |
| `POSTMARK_FROM`, `POSTMARK_MESSAGE_STREAM` | Optional, with Postmark's token in the secrets file: a second fallback, its sender and stream (default `outbound`) |
| `OBSERVABILITY_PAGE_EMAILS`, `OBSERVABILITY_DIGEST_EMAILS` | Optional: where Voice's pages and its daily digest go, comma separated. Empty: neither is sent |
| `ANTHROPIC_TEXT_MODEL` | Optional: the model of the LLM jobs' fallback (default `claude-haiku-5-5`), with `ANTHROPIC_API_KEY` in the secrets file |
| `STRIPE_TAX` | Optional, with Stripe's two keys in the secrets file: `on` once Stripe Tax is set up there. Empty: no sales tax is added ([Payments and other products](#payments-and-other-products)) |
| `AUTHORIZENET_MODE`, `AUTHORIZENET_CURRENCY` | Optional, with Authorize.net's three keys in the secrets file: `test` (the default) or `live`, and the one currency the account takes (default `CAD`) |
| `BILLING_TAX_RATES` | Optional, with Authorize.net: the sales tax Voice adds there, in percent for each of the 13 provinces and territories, such as `CA-ON=13,CA-QC=14.975,…`. Empty: none is added |
| `VOICE_PRODUCT_ORG_IDS` | Optional: the kit IDs of the organizations of other DevResponse products, such as AlloPages, comma separated. Empty: no product can open a Voice account |
| `BILLING_UNIT_COSTS` | Optional: what each unit costs you, in cents of CAD, for each organization's margin (modules/billing/service runbook lists the names). Empty: margins aren't shown |

### 3. The secrets

`.env.prototype-<name>.secrets`. Give the keys of the parts you turn on, and leave the rest empty:

| Secret | What it is |
| --- | --- |
| `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET` | The operator's OpenAI project: an API key of the project, its ID (`proj_…`), and the `whsec_` secret of its webhook ([Calls](#calls)). Empty: placeholders, and no call connects |
| `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN` | The operator's Twilio account or subaccount: its `AC…` SID, an API key made in it (`SK…` and its secret), and its auth token. Empty: placeholders |
| `RESEND_API_KEY`, `MAILGUN_API_KEY` | The key of the kit's email provider, the one `EMAIL_PROVIDER` names. Voice's own email uses the same Resend key, once `RESEND_FROM` is set |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | An R2 API token with Object Read & Write on the files bucket only |
| `R2_DELETION_LOG_ACCESS_KEY_ID`, `R2_DELETION_LOG_SECRET_ACCESS_KEY` | A second token, with Object Read & Write on the deletion log's bucket only |
| `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` | The access key of an IAM user allowed only `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity` |
| `POSTMARK_SERVER_TOKEN` | The Server API token of the Postmark server that sends |
| `ANTHROPIC_API_KEY` | An Anthropic API key, for the LLM jobs' fallback |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Stripe's secret key, a test one (`sk_test_…`), and the `whsec_…` secret of its webhook endpoint. Empty: nothing can be bought |
| `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`, `AUTHORIZENET_SIGNATURE_KEY` | Optional: the keys of an Authorize.net sandbox account, the second payment provider |

Below them, `up` writes what it makes and what the kit gives it, so a later run, `reset` included, sets the same values. Leave these lines as they are:

| Kept by `up` | What it is |
| --- | --- |
| `POSTGRES_PASSWORD`, `VOICE_DB_PASSWORD`, `KIT_DB_PASSWORD` | The Postgres superuser's password and the `voice` and `kit` roles' |
| `BETTER_AUTH_SECRET`, `CRON_SECRET` | The kit's session secret, and the secret its daily routes take |
| `API_JWT_PRIVATE_KEY` | The Ed25519 key the kit signs its tokens with, Voice's included |
| `SEED_ADMIN_PASSWORD` | The first super admin's password: sign in with it |
| `CALL_TOKEN_KEYS`, `DO_NOT_CALL_HMAC_KEYS` | Voice's call token key and do-not-call key, each `proto:<secret>` |
| `CREDENTIALS_LOCAL_KEY` | The local key that wraps the organizations' own vendor keys (no AWS KMS in a prototype) |
| `SSO_HANDOFF_PRIVATE_KEY` | With `AUTH_HOST` and `UI_HOST`: the key the kit signs its app switcher's handoffs with |
| `KIT_PLATFORM_CLIENT_ID`, `KIT_PLATFORM_CLIENT_SECRET` | Voice's platform client in the kit, registered by the `connect` step |
| `KIT_PLANS_CLIENT_ID`, `KIT_PLANS_CLIENT_SECRET` | The client Voice's billing tells the kit each organization's tier with, registered by the `connect` step |

### 4. `doctor`: check before making anything

`bun infra/src/cli.ts prototype doctor <name>` checks, and changes nothing: the Railway CLI's version and your sign-in, Node, `bun install`, `ADMIN_EMAIL`, the operator keys, the kit's email, each part of Voice's settings, `AUTH_HOST` and `UI_HOST`, and the four published images. It reads every Voice setting with Voice's own checks, the ones the edge and the runner make when they start, so a value they would refuse (an R2 account ID that isn't 32 hexadecimal characters, a region that isn't an AWS region, an address that isn't one) stops here and not in a crashed deployment. `ok` lines are fine, `note` lines say what is off and why, and each `FIX` line says what to change. `up` makes the same checks before it makes anything.

### 5. `up`: make and deploy the project

`bun infra/src/cli.ts prototype up <name>` runs these steps in order and records each one in `.env.prototype-<name>.state.json`:

| Step | What it does |
| --- | --- |
| `project` | `railway init`: a new project, with one environment, `production` |
| `link` | Links the checkout to it, so the next steps act on it |
| `apply` | `railway config apply --file infra/railway/prototype.ts`: the seven services (eight with the Voice UI), the volume, the health checks and every variable, with every secret and setting from the two files, but no service gets its image yet, so Railway deploys nothing. Railway deploys a service as soon as it has an image, so this way nothing starts before its domain, its secrets and what it needs are there |
| `secrets` | Makes the missing secrets, writes them to the secrets file, and sets each secret, operator key and Voice setting on the service that holds it with `railway variable set --stdin` |
| `domains` | A Railway domain for `kit` (port 3000) and for `edge` (port 8080) |
| `deploy` | Gives the services their images in waves, with one more apply per wave, and waits for each wave to deploy well before the next: `postgres` and `parser`, then `kit-migrate` (the kit's migrations and seed; its pre-deploy command waits until Postgres accepts connections), then `kit` (its health check needs the migrations) |
| `connect` | Waits until the kit answers on its Railway domain, then connects Voice to it: signs in as the admin, reads the operator organization, registers Voice's platform client (`platform.voice.lookup`) and the one its billing sends tiers with (`platform.plans.write`), and sets the client's ID and secret on `edge` and `VOICE_OPERATOR_ORG_ID` on `kit` and `edge`, without a deploy |
| `voice` | Gives `edge` and `runner` their image, so they start with all of that, and deploys `kit` again, which reads `VOICE_OPERATOR_ORG_ID` only when it starts. Then `kit-cron` gets its image |
| `ready` | Waits, up to 20 minutes, until the kit answers `/api/health/ready` and the edge answers `/healthz` on their Railway domains |
| `ui` | Only with `AUTH_HOST` and `UI_HOST`: adds the two hosts to Railway, gives `voice-ui` its source, so Railway builds and deploys it (the first build takes several minutes; the step waits up to 30), and registers the UI in the kit's app catalog ([The Voice UI](#the-voice-ui)) |

So each service deploys once, and the kit twice, each time with everything it needs. Railway runs at most 3 deployments at once in a Hobby workspace (10 on Pro) and queues the rest, so no wave starts more than 3. If Railway starts no deployment for a service within 90 seconds of giving it its image, `up` starts one (`railway redeploy --from-source`). A wave waits up to 15 minutes; a health check that never passes fails its deployment after 5 minutes. If a step fails, `up` stops and says what failed: fix it and run `up` again, which skips the finished steps, waits for the deployments under way and deploys again only those that failed. `--dry-run` prints what each step would run and changes nothing.

Before every apply, `up` asks Railway for its plan (`railway config plan --json`, which it never prints: the plan holds the secrets the apply writes). The plan says how big Railway made the database's volume and in which region, and every apply after the first declares the volume so: Railway's CLI reads a volume declared without them as one to move, a destructive change it won't apply without a confirmation. An apply that deletes what the files no longer give (turning the kit's email or the UI's storage off) is confirmed, and `up` lists the variables Railway deletes. Any other deletion or change in the plan stops `up` before the apply ([`up` stops before an apply](#up-stops-before-an-apply)).

At the end `up` prints what runs: the kit's URL (the admin console), the Voice UI's, the Voice API's and the OpenAI webhook's, then a line for calls, the kit's email, Voice's storage, Voice's email and the alerts, each on or off, and what is left to do (step 6).

### 6. After `up`: DNS, CORS and the webhook

Three things are yours to do, each once, as `up` prints them:

1. **The DNS records**, with `AUTH_HOST` and `UI_HOST`. For each host, a `CNAME` to the target Railway names and a `TXT` record that proves the host is yours, at the domain's DNS provider. For the dev hosts they go in the `devresponse.com` zone: `CNAME` records named `dev-auth` and `dev-voice`, and `TXT` records named `_railway-verify.dev-auth` and `_railway-verify.dev-voice`. Railway then issues each host's certificate, usually within an hour of the records resolving. With Cloudflare, make the `CNAME`s DNS only (grey cloud); if you proxy them, set SSL/TLS to Full, not Full (Strict). `status <name>` shows each host's records and whether Railway sees them. Until they resolve, no browser can sign in and Voice refuses the kit's tokens ([The Voice UI](#the-voice-ui)).
2. **The files bucket's CORS rules**, with storage and the Voice UI. `up` writes them to `.env.prototype-<name>.cors.json`, allowing the UI's origin to upload (`PUT` with `Content-Type`) and read (`GET`), and prints the command that sets them, which asks you to confirm:

   ```sh
   npx wrangler r2 bucket cors set voice-files-<name> --file .env.prototype-<name>.cors.json
   ```

   Without them the browser refuses every upload from the UI. Run it again after a change of `UI_HOST`.
3. **The OpenAI webhook**, for calls. In the OpenAI project, add a webhook with the URL `up` printed, `https://<edge domain>/hooks/openai/env_openai`, then put its `whsec_` secret in `OPENAI_WEBHOOK_SECRET` and run `up` again ([Calls](#calls)).

### 7. Sign in

Open the kit and sign in as `ADMIN_EMAIL` with `SEED_ADMIN_PASSWORD` from the secrets file: at `https://<AUTH_HOST>`, such as `https://dev-auth.devresponse.com`, and only there, once the DNS records resolve; without hosts, at the kit's Railway domain, which `up` printed. You are the operator organization's super admin. Make test organizations and people there; then open the Voice UI at `https://<UI_HOST>`, or pick DevResponse Voice in the kit's app switcher. Without the UI, call Voice's API with a token the kit mints for a session (`POST /api/v1/auth/token`, grant `session`, resource `https://<edge domain>/v1`).

Use **Sign in**, not **Sign up**: the admin's account exists and is verified already. Signing up with an address that has an account shows the same "verify your email" page as a new sign-up and sends nothing, by design (the kit never says which addresses have accounts). People you make in the kit as the admin (**Users → New user**, with the status **Active**) are verified, and sign in with the password you give them, with or without email. People who sign up themselves need the verification email, so they need [the kit's email](#the-kits-email).

## The Voice UI

The Voice UI is `app-voice` from `devresponse/devresponseapps`, the kit's side app for Voice, deployed as it is: built by its own `Dockerfile`, set up with the kit's settings for an Option C side app (kit `docs/integration-satellite-apps.md` §5.2), and connected to the kit as the kit's `docs/configuration.md`, "Connecting Voice, step by step", says. It has no sign-in of its own: it reads the kit's session cookie. So the kit and the UI must be on two hosts directly under one domain of yours, which the cookie then covers, and it can't be Railway's: `up.railway.app` is a public suffix, which no browser lets a cookie cover. `AUTH_HOST` is the host people sign in at: the kit, with its sign-in and admin console. `UI_HOST` is the UI's. The hosts are (Yuri, 11 December 2026):

| | `AUTH_HOST`: the kit, sign-in and admin | `UI_HOST`: the Voice UI |
| --- | --- | --- |
| Dev, this prototype | `dev-auth.devresponse.com` | `dev-voice.devresponse.com` |
| Production | `auth.devresponse.com` | `voice.devresponse.com` |

The prototype's own Voice API stays on its Railway domain. Production's Voice API is at `api.voice.devresponse.com` (Yuri, 11 December 2026; `infra/railway/project.ts`, infra QUESTIONS.md Q5).

What it needs:

1. **Access to the domain's DNS**, here `devresponse.com`'s.
2. **Railway's access to `devresponse/devresponseapps`.** The repository is private, so Railway builds the UI from GitHub (a private image needs Railway's Pro plan). Give Railway's GitHub app, **Railway App**, access to it: in GitHub, the `devresponse` organization's settings → GitHub Apps → Railway App → Configure → Repository access. The Railway account that runs `up` must be connected to GitHub (Railway's account settings).

The hosts are lower case, with no `https://`, port, path or trailing dot, and both directly under the same domain. `doctor` checks them, and refuses a reserved name (`example.com`, `.test`, `localhost`), a domain a hosting provider shares with all its customers (`up.railway.app` and the like), and two hosts under different domains. A settings file made before these two has a `DOMAIN` line instead, and one set up on 11 December may say `KIT_HOST`, the first name of `AUTH_HOST`: `up` refuses either while it holds a value, and says what to set. Delete the old line, or leave it empty.

On a new instance the first apply has the hosts already, so the kit starts on its host, and the `ui` step adds the hosts to Railway, prints their DNS records, gives `voice-ui` its source and registers the UI in the kit's app catalog, as "Connecting Voice" step 4 says: enterprise app `voice`, origin `https://<UI_HOST>`, audience `devresponse-app:voice`, status available. Given to a prototype that runs already, the hosts are applied first: the kit, the edge and the runner deploy again with them, and the kit gets its handoff key (`SSO_HANDOFF_PRIVATE_KEY`).

What changes with it:

- **The kit moves to `https://<AUTH_HOST>`**: its own URL and the issuer of its handoffs; its cookie's domain is the domain both hosts are under (`.devresponse.com`); `UI_HOST` is the only host a side app may be registered at (`SSO_ALLOWED_ORIGIN_SUFFIXES`, which the kit matches as the host itself or a host under it). The edge and the runner check the kit's tokens against that origin (`KIT_URL`) and allow the UI's origin, and only it, in the browser (`VOICE_UI_ORIGIN`).
- **Sign in only at `https://<AUTH_HOST>`.** No browser keeps a session on the kit's Railway domain, and the kit trusts only its own origin. The deploy command goes on reaching the kit on its Railway domain, which needs no DNS.
- **One session for both.** The UI is signed in whenever the kit is, as the same user, with the same permissions; signing out of either signs out of both.
- **The cookie covers all of `devresponse.com`.** Every site under it receives the kit's session cookie, so keep any site a third party runs (a help center or a marketing site, say) on another domain. A kit on production's hosts has the same cookie domain and sets a cookie of the same name, so one browser is signed in to only one of the two kits at a time: use a browser profile of its own for the dev deployment.
- **The UI follows devresponseapps `main`.** Railway builds and deploys it again after each merge there that changes what its image is built from (the service's watch paths: `app-voice/`, `vendor/` and the workspace's root files, such as `package.json` and `pnpm-lock.yaml`), as the other services follow their `main-` tags.
- **Changing `AUTH_HOST` or `UI_HOST`** moves both: `up` deletes the old hosts, adds the new ones and prints their records, and updates the app's entry in the kit. Remove the old records yourself, and set the bucket's CORS rules again.
- **Emptying them is refused,** because an apply can't take the kit back to its Railway domain without breaking its sign-in. Set them again, or `reset` to start over without the UI.
- **Each instance needs hosts of its own** ([Starting over, or a second instance](#starting-over-or-a-second-instance)). Railway's Hobby plan allows 2 custom domains per service; the prototype uses one on `kit` and one on `voice-ui`.

## Voice from Claude

The prototype can be run from Claude: calls, messages, appointments, agents, settings and, for the operator, the platform (design 10.11; `packages/connector/README.md` lists the tools). There is nothing to set: `up` turns on the kit's approvals and prints both addresses, and the edge serves the connectors once `connect` gave it Voice's platform client.

1. In Claude, open **Settings → Connectors** and add a custom connector with `https://<edge domain>/mcp/voice`. In Claude Code: `claude mcp add --transport http voice https://<edge domain>/mcp/voice`, then `/mcp` to sign in.
2. Sign in to the kit in the page that opens, and approve. With hosts, that is at `https://<AUTH_HOST>`, so its DNS records must resolve first. Without them it is the kit's Railway domain.
3. Ask Claude something small first, such as "Show my Voice settings".

The operator's tools are a connector of their own, `https://<edge domain>/mcp/operator`, for people with an operator role. An organization can use Voice once the operator turned it on, so on a new prototype connect that one first and ask "Turn Voice on for this organization, in Toronto time and Canadian English". Claude does only what the person's roles allow, and shows a preview before anything that can't be taken back. Secrets are never entered in Claude: vendor keys, a messaging app's key, webhooks and contacts' PINs are in the Voice UI, so without hosts those are set over the API. To disconnect, use **Account → Connected apps** in the kit.

If Claude can't connect, open `https://<edge domain>/.well-known/oauth-protected-resource/mcp/voice`: a 404 means `connect` hasn't run, or failed (`status <name>`).

## Voice's storage

Voice keeps uploads, documents, greetings and recordings in a Cloudflare R2 bucket, and writes every deletion to a second bucket, the deletion log, before it deletes anything (packages/adapters/storage-r2). Without storage, those fail, deleting a document answers 503, and the rest of Voice works. The Voice UI's pages upload and play files with links Voice signs, straight from R2.

1. **Two buckets.** With Cloudflare's CLI (`npx wrangler login` once), or in the Cloudflare dashboard under R2:

   ```sh
   npx wrangler r2 bucket create voice-files-<name>
   npx wrangler r2 bucket create voice-deletion-log-<name>
   ```

   The lifecycle rules and locks staging's buckets have (infra/runbook.md, step 1) aren't needed in a prototype, which has no backups to replay the log into.
2. **Two R2 API tokens**, in the dashboard: R2 → Manage API tokens → Create API token, with the permission **Object Read & Write** and **Apply to specific buckets only**: one for `voice-files-<name>`, one for `voice-deletion-log-<name>`. Each shows an Access Key ID and a Secret Access Key once. The account ID is on R2's overview page, 32 hexadecimal characters.
3. **The settings file:** `R2_ACCOUNT_ID`, `R2_BUCKET=voice-files-<name>` and `R2_DELETION_LOG_BUCKET=voice-deletion-log-<name>`. The two buckets must differ.
4. **The secrets file:** the files bucket's token in `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, the deletion log's in `R2_DELETION_LOG_ACCESS_KEY_ID` and `R2_DELETION_LOG_SECRET_ACCESS_KEY`.
5. **`doctor`, then `up`.** `up` sets them on the edge, which the runner reads them from, and gives the Voice UI R2's origin for the account (`VOICE_STORAGE_ORIGINS`), so its pages may reach it. With the UI, it writes the files bucket's CORS rules and prints the command that sets them (step 6).

Never give the parser a token: it opens untrusted files and holds no key (design 7.7).

## Calls

With empty vendor keys the edge and the runner get placeholder values: every service starts, the API works and nothing reaches OpenAI or Twilio, so no call connects. To make calls:

1. **An OpenAI project and a Twilio account** for this prototype alone, with test keys and a spending cap, never production's. Each instance needs its own: a project sends every incoming call to its one webhook, and the safety net keeps one Function per Twilio account.
2. **The webhook.** Run `up` once without the keys, so the edge has its domain, then add a webhook to the OpenAI project with the URL `up` printed, `https://<edge domain>/hooks/openai/env_openai`.
3. **The secrets file:** the seven keys (step 3), the webhook's `whsec_` secret in `OPENAI_WEBHOOK_SECRET`. Then run `up` again: it sets them on the edge and deploys the edge and the runner again.

Once every key is real, `up` also names the operator's trunk at the carrier, `VOICE_PLATFORM_TRUNK_NAME=voice-<PROJECT_NAME>`, and the runner makes it within a minute: buying a number needs it (apps/server runbook, "Buying a number answers 503"). With a placeholder left, it is unset and the runner makes none.

## The kit's email

Without an email provider the kit runs in its outbox-only mode: every email (email verification, password reset, invitation) is written to its outbox and never sent, though its pages still say "we've sent you a link". The links aren't readable there either, because the kit stores a copy with each one-time link removed. Signing in with a password works without email ([Sign in](#7-sign-in)).

The kit sends with Resend or Mailgun. To turn it on:

1. **An account and a sender.** Verify a domain you own with the provider (DNS records it gives you), and pick a sender on it, such as `DevResponse <no-reply@your-domain>`. The kit refuses a sender on `localhost`, `example.com`, a `.test` domain or any other reserved name, and then doesn't start, so `doctor` and `up` check it first with the kit's own rule. For a first test without a domain, Resend's `onboarding@resend.dev` works, but Resend delivers it only to the address of your own Resend account and refuses every other recipient.
2. **An API key** that can send, made for the prototype alone.
3. **The settings file:** `EMAIL_PROVIDER=resend` (or `mailgun`) and `EMAIL_FROM=<the sender>`. For Mailgun also `MAILGUN_DOMAIN=<the sending domain>`, which the sender must be on, and `MAILGUN_BASE_URL=https://api.eu.mailgun.net` for an account in Mailgun's EU region.
4. **The secrets file:** `RESEND_API_KEY=<key>` (or `MAILGUN_API_KEY`).
5. **`doctor`, then `up`.**

The provider and the sender reach the kit through the definition file, which declares the kit's every variable: an email variable set by hand on `kit` in Railway goes at the next apply, so put them in the files. To turn the email off, empty `EMAIL_PROVIDER` and run `up` again.

To check it, sign in as the admin and open **Email outbox** (under Communication). **Send test email** there sends one at once. Each email in the list is Sent, Pending (tried again by the daily outbox drain), Failed, or Logged (kept only, with no provider), and its page shows the provider's error. A `403` from Resend means the sender's domain isn't verified, or `onboarding@resend.dev` was sent to someone other than you.

## Voice's email, alerts and fallbacks

Voice sends its own emails, apart from the kit's: an organization's staff hear about the messages, appointments and voicemails a call leaves, its owners about an organization key that stopped working, its billing managers about allowances, and the operator gets Voice's pages and its daily digest. Resend sends them. Amazon SES and Postmark are its fallbacks: each can take over once its keys are given and an operator has prepared it. The LLM jobs run on the operator's OpenAI key, with Anthropic as their fallback. Each part is optional and given whole:

| Part | Settings file | Secrets file |
| --- | --- | --- |
| Email, Resend | `RESEND_FROM`, a sender on a domain verified in Resend | `RESEND_API_KEY`: a key with Sending access is enough. It is the same line the kit's email uses |
| A fallback, Amazon SES | `SES_FROM`, a sender on an identity verified in SES; `SES_REGION`, optional (default `ca-central-1`); `SES_CONFIGURATION_SET`, optional | `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`: an IAM user allowed only `ses:SendEmail`, `ses:GetAccount` and `ses:GetEmailIdentity` |
| A second fallback, Postmark | `POSTMARK_FROM`, a sender on a confirmed signature or domain; `POSTMARK_MESSAGE_STREAM`, optional (default `outbound`) | `POSTMARK_SERVER_TOKEN` |
| Pages and the daily digest | `OBSERVABILITY_PAGE_EMAILS`, `OBSERVABILITY_DIGEST_EMAILS`: addresses, comma separated | none |
| The LLM jobs' fallback, Anthropic | `ANTHROPIC_TEXT_MODEL`, optional (default `claude-haiku-5-5`) | `ANTHROPIC_API_KEY` |

Resend's `onboarding@resend.dev` works as the sender for a first test, but Resend delivers it only to the address of your own Resend account. An SES account still in SES's sandbox sends only to addresses verified in it, which is enough for a prototype: verify the addresses you test with. Pages and the digest go by Voice's email, so they need Resend's settings. Without them, Voice's emails fail and are tried again, and the rest of Voice works.

## Payments and other products

Without payments, organizations use the Free tier, trials, gifted credits and the plans an operator manages, and nobody can buy anything. To let them, in Stripe's **test mode**, which moves no money:

1. **The keys.** In a Stripe account's test mode, copy the secret key (`sk_test_…`) into `STRIPE_SECRET_KEY`.
2. **The webhook.** Add an endpoint with the URL `https://<edge domain>/hooks/billing/stripe` and the events listed in [packages/adapters/billing-stripe/runbook.md](../../packages/adapters/billing-stripe/runbook.md), and copy its `whsec_…` secret into `STRIPE_WEBHOOK_SECRET`.
3. **Sales tax**, only if you want to see it: set up Stripe Tax in test mode, then `STRIPE_TAX=on`.
4. **`doctor`, then `up`.** Pay with Stripe's test card `4242 4242 4242 4242`.

A live key (`sk_live_…`) charges real cards: never give one to a prototype.

**Authorize.net**, the second provider, is optional. Give the three keys of a sandbox account and set its webhook as [packages/adapters/billing-authorizenet/runbook.md](../../packages/adapters/billing-authorizenet/runbook.md) says. New purchases still go to Stripe until an operator prepares Authorize.net and switches `payments` to it.

Another DevResponse product, such as AlloPages, may open a Voice account for a business it verified once `VOICE_PRODUCT_ORG_IDS` has the kit ID of the product's own organization, and its client in the kit holds `voice.enrolments.manage` (modules/core/org-api runbook).

## Changing a setting

Edit the two files and run `up` again. Once the steps are done, every run compares four groups of settings with what it last set (the state file keeps a fingerprint of each, never the values), and for a group that changed it sets the new values, deletes from Railway an optional one you emptied, and deploys again only the services that read the group:

| Group | Deployed again |
| --- | --- |
| The vendor keys, and the trunk's name that comes with them | `edge`, `runner` |
| The kit's email | `kit` |
| Voice's storage, email, alerts, fallbacks, payments and products | `edge`, `runner` |
| The Voice UI's storage origin, from `R2_ACCOUNT_ID` | `voice-ui` |

A change of `AUTH_HOST` or `UI_HOST` moves the kit and the UI ([The Voice UI](#the-voice-ui)). `PROJECT_NAME`, `RAILWAY_WORKSPACE` and `ADMIN_EMAIL` are used when the project and the admin are made: leave them, or `reset` to use new ones.

A prototype deployed before `up` kept a group's fingerprint counts as changed for it once: the vendor keys and the kit's email are set again, and the kit, the edge and the runner deploy again. Voice's settings and the UI's storage origin were never set on one, so nothing happens for them until you give them.

## Updating to a newer version

`up` skips the steps it has done, so it doesn't bring a deployed prototype the definition and the images of a newer version. `update` does. Pull `main`, run `bun install`, wait until the merge's images are published, then:

```sh
bun infra/src/cli.ts prototype update <name>
```

It deploys the parser and the kit's migrations again, applies the definition (new variables, health checks, the number of copies), runs `connect` for what a newer Voice needs in the kit, and deploys the kit, the edge and the runner from their newest image, waiting for each. The edge's and the runner's own migrations run before their new copies start. The old copies answer until the new ones do. `--dry-run` lists the steps.

`--postgres` also deploys Postgres again, first. Voice and the kit have no database for about a minute, so use it only when `infra/postgres/` changed, such as the 250 connections two copies of each service need. Migrations aren't undone by going back a version: **take a copy of both databases first**.

## Starting over, or a second instance

**The same instance from scratch:** `bun infra/src/cli.ts prototype reset <name> --yes` deletes the Railway project, with every service, database and volume, and runs `up`, which makes a new one. It checks the files first, so a mistake there stops it before anything is deleted. The two files are kept, so the admin signs in with the same password and every key and setting stays; the kit's platform client and the UI's app entry are registered again. What changes:

- **New Railway domains** for the kit and the edge: set the OpenAI webhook to the new URL `up` prints.
- **New DNS records** for the same hosts: Railway gives each new host its own `CNAME` target and `TXT` value, and `up` prints them, to replace the old ones. If Railway refuses a host because the old project still holds it, wait for the deletion to finish and run `up` again.
- **The buckets keep their files** and the deletion log its entries, which the new database doesn't know. Empty both if you want a clean start. Their CORS rules stay.
- **Twilio keeps what the old instance bought.** The runner finds the trunk by its name and keeps it; numbers bought through the old instance stay in the Twilio account, unknown to the new one, so release them in Twilio.

**A second instance beside the first:** `init` a new name, with hosts of its own (such as `dev2-auth.devresponse.com` and `dev2-voice.devresponse.com`), buckets of its own, and an OpenAI project and a Twilio account of its own. Hosts, buckets and vendor accounts can't be shared: a host's records point at one Railway service, a deletion log records one database, an OpenAI project's webhook reaches one edge, and a Twilio account keeps one trunk and one safety net. To move an instance's hosts to a new one, `down` the old one first.

`down <name> --yes` deletes the project and keeps the two files, so a later `up` makes a new instance with them, as `reset` does.

## Every variable, by service

What each service gets, and where each value comes from: "the definition" is `infra/railway/prototype.ts`, set again on every apply; "the settings file" and "the secrets file" reach Railway through `up` ([Changing a setting](#changing-a-setting)); "made by `up`" is kept in the secrets file; `${{service.NAME}}` is Railway's reference to another service's variable. Without `AUTH_HOST` and `UI_HOST`, the kit's origin is its Railway domain.

### `postgres`

| Variable | Value | What for |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Made by `up` | The superuser, which only Postgres's own start uses |
| `VOICE_DB_PASSWORD` | Made by `up` | The `voice` role: the edge's and the runner's `DATABASE_URL` |
| `KIT_DB_PASSWORD` | Made by `up` | The `kit` role, which the image's first start makes with the `kit` database (`initdb/20-kit.sh`): the kit's, `kit-migrate`'s and `voice-ui`'s `DATABASE_URL` |
| `VOICE_BACKUPS` | `off`, the definition | Nothing is archived (Limits) |

### `kit-migrate`

| Variable | Value | What for |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://kit:<KIT_DB_PASSWORD>@<postgres's private domain>:5432/kit`, the definition | The kit's database |
| `DB_SCHEMA` | `auth` | The schema of the kit's sign-in tables |
| `BETTER_AUTH_SECRET` | `${{kit.BETTER_AUTH_SECRET}}` | The kit's auth migrator loads the kit's configuration, which needs it |
| `BETTER_AUTH_URL`, `SSO_HANDOFF_ISSUER` | `https://<AUTH_HOST>`, the definition | The kit's origin, as the kit has it |
| `SSO_HANDOFF_AUDIENCE_PREFIX`, `SSO_HANDOFF_APPLICATION_ID` | `devresponse-app`, `main` | As the kit has them |
| `SEED_ADMIN_EMAIL` | `ADMIN_EMAIL`, the settings file | The first super admin, made once by the seed |
| `SEED_ADMIN_PASSWORD` | Made by `up` | Their password |

### `kit`

| Variable | Value | What for |
| --- | --- | --- |
| `PORT` | `3000` | |
| `DATABASE_URL`, `DB_SCHEMA` | As on `kit-migrate` | The kit's database |
| `BETTER_AUTH_SECRET` | Made by `up` | Signs the kit's sessions; `kit-migrate` and `voice-ui` read it from here |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`, `SSO_HANDOFF_ISSUER` | `https://<AUTH_HOST>`, the definition | The kit's own origin: its links, its sign-in and the issuer of its handoffs |
| `SSO_HANDOFF_AUDIENCE_PREFIX`, `SSO_HANDOFF_APPLICATION_ID` | `devresponse-app`, `main` | The app switcher's handoffs, in which the kit is the app `main` |
| `CLIENT_IP_SOURCE` | `x-real-ip` | Railway's proxy puts the client's address in that header |
| `CRON_SECRET` | Made by `up` | The secret `kit-cron` calls the daily routes with |
| `API_JWT_ENABLED` | `1` | The kit mints tokens, Voice's among them |
| `API_JWT_PRIVATE_KEY` | Made by `up` | Signs them; Voice reads the public key at `<KIT_URL>/api/v1/jwks.json` |
| `VOICE_PUBLIC_ORIGIN` | `https://<the edge's Railway domain>` | The Voice API the kit mints tokens for, `<origin>/v1` |
| `VOICE_OPERATOR_ORG_ID` | Set by the `connect` step | The operator organization, the only one whose roles may carry Voice's operator keys |
| `OAUTH_PROVIDER_ENABLED` | `1` | A person can approve an app such as Claude in the kit ([Voice from Claude](#voice-from-claude)) |
| `OAUTH_PROVIDER_RESOURCES` | Voice's two connectors at the edge's domain, the definition | What an app may be approved for, in the words the approval page shows |
| `EMAIL_PROVIDER`, `EMAIL_FROM` | The settings file, only with a provider | The kit's email |
| `RESEND_API_KEY`, `MAILGUN_API_KEY` | The secrets file, the provider's only | The provider's key |
| `MAILGUN_DOMAIN`, `MAILGUN_BASE_URL` | The settings file, Mailgun only | Mailgun's sending domain and region |
| `COOKIE_DOMAIN` | `.<the hosts' domain>`, only with hosts | The session cookie the Voice UI reads |
| `SSO_ALLOWED_ORIGIN_SUFFIXES` | `<UI_HOST>`, only with hosts | The one host a side app may be registered at |
| `SSO_HANDOFF_PRIVATE_KEY` | Made by `up`, only with hosts | Signs the app switcher's handoffs; never the same key as `API_JWT_PRIVATE_KEY` |

### `kit-cron`

| Variable | Value | What for |
| --- | --- | --- |
| `KIT_URL` | `https://<the kit's Railway domain>`, even with hosts | Where it calls the kit, which needs no DNS |
| `CRON_SECRET` | `${{kit.CRON_SECRET}}` | |

### `edge` and `runner`

Both get the same names. The edge holds each secret and each value `up` sets, and the runner reads it from the edge (`${{edge.NAME}}`), so a value is set once.

| Variable | Value | What for |
| --- | --- | --- |
| `ROLE`, `PORT` | `edge` or `runner`, `8080` | |
| `NODE_ENV`, `CREDENTIALS_KEY_WRAPPER`, `KMS_KEY_ID` | `prototype`, `local`, a placeholder | Organizations' own keys are wrapped by a local key, not AWS KMS (Limits) |
| `CREDENTIALS_LOCAL_KEY` | Made by `up` | That local key |
| `CALL_TOKEN_KEYS`, `DO_NOT_CALL_HMAC_KEYS` | Made by `up` | The call tokens' key and the do-not-call list's key |
| `DATABASE_URL` | `postgresql://voice:<VOICE_DB_PASSWORD>@<postgres's private domain>:5432/voice` | Voice's database |
| `PARSER_URL` | The parser's private address | Where uploaded files are opened |
| `KIT_URL` | `https://<AUTH_HOST>` | The issuer of the kit's tokens, and where Voice reads the kit's keys and organizations |
| `VOICE_PUBLIC_ORIGIN` | `https://<the edge's Railway domain>` | Where vendors send webhooks and voice engines reach the tools |
| `VOICE_UI_ORIGIN` | `https://<UI_HOST>`, only with hosts | The one browser origin the API allows |
| `OBSERVABILITY_SWITCHES_OFF` | `wal_archive,backups` | Nothing archives, so those dead man's switches stay quiet |
| `VOICE_OPERATOR_ORG_ID`, `KIT_PLATFORM_CLIENT_ID`, `KIT_PLATFORM_CLIENT_SECRET` | Set by the `connect` step | The operator organization, and the client Voice reads the kit's organizations and people with |
| `KIT_PLANS_CLIENT_ID`, `KIT_PLANS_CLIENT_SECRET` | Set by the `connect` step | The client Voice's billing tells the kit each organization's tier with. Unset with a kit that doesn't know tiers yet |
| `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN` | The secrets file, or placeholders | The operator's vendor keys ([Calls](#calls)) |
| `VOICE_PLATFORM_TRUNK_NAME` | `voice-<PROJECT_NAME>`, only with every vendor key | The operator's trunk at the carrier |
| `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_DELETION_LOG_BUCKET` | The settings file | Voice's storage |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_DELETION_LOG_ACCESS_KEY_ID`, `R2_DELETION_LOG_SECRET_ACCESS_KEY` | The secrets file | Its two tokens |
| `RESEND_FROM` | The settings file, only for Voice's email | The sender of Voice's email |
| `RESEND_API_KEY` | The secrets file, only with `RESEND_FROM` | Resend's key |
| `SES_FROM`, `SES_REGION`, `SES_CONFIGURATION_SET` | The settings file | A fallback of Voice's email |
| `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` | The secrets file | SES's key |
| `POSTMARK_FROM`, `POSTMARK_MESSAGE_STREAM` | The settings file | A second fallback |
| `POSTMARK_SERVER_TOKEN` | The secrets file | Postmark's token |
| `OBSERVABILITY_PAGE_EMAILS`, `OBSERVABILITY_DIGEST_EMAILS` | The settings file | Where pages and the digest go |
| `ANTHROPIC_TEXT_MODEL` | The settings file | The LLM jobs' fallback |
| `ANTHROPIC_API_KEY` | The secrets file | Anthropic's key |
| `STRIPE_TAX` | The settings file | Whether Stripe adds the sales tax |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | The secrets file | Stripe's key and its webhook's secret |
| `AUTHORIZENET_MODE`, `AUTHORIZENET_CURRENCY` | The settings file | Authorize.net's mode and currency |
| `BILLING_TAX_RATES` | The settings file | The sales tax of each province, for Authorize.net |
| `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY`, `AUTHORIZENET_SIGNATURE_KEY` | The secrets file | Authorize.net's keys |
| `VOICE_PRODUCT_ORG_IDS` | The settings file | The products that may open a Voice account |
| `BILLING_UNIT_COSTS` | The settings file | What each unit costs, for margins |

Every other variable Voice reads ([infra/runbook.md](../../infra/runbook.md), "The app services' variables": the later vendors, storage's fallback, KMS, the probe calls, the OTLP export and the tuning settings) is declared on both, with no value: Voice uses its defaults, the parts they turn on stay off, and an apply never removes one set by hand. The image sets `VOICE_VERSION`.

### `parser`

| Variable | Value | What for |
| --- | --- | --- |
| `ROLE`, `PORT`, `NODE_ENV` | `parser`, `8080`, `prototype` | Nothing else: it opens untrusted files with no database and no key (design 7.7) |

### `voice-ui`

Only with `AUTH_HOST` and `UI_HOST`: the kit's settings for an Option C side app (kit `docs/integration-satellite-apps.md` §5.2).

| Variable | Value | What for |
| --- | --- | --- |
| `PORT` | `3000` | |
| `RAILWAY_DOCKERFILE_PATH` | `app-voice/Dockerfile` | Railway builds that Dockerfile from the repository's root |
| `DATABASE_URL`, `DB_SCHEMA` | The kit's, as on `kit` | It reads the kit's sessions and people |
| `BETTER_AUTH_SECRET` | `${{kit.BETTER_AUTH_SECRET}}` | To read the kit's session cookie |
| `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL` | `https://<UI_HOST>` | Its own origin |
| `NEXT_PUBLIC_PRODUCTION_HOST` | `<UI_HOST>` | Its own host |
| `NEXT_PUBLIC_APP_NAME` | `DevResponse Voice` | Its name on its pages |
| `COOKIE_DOMAIN` | `.<the hosts' domain>` | The kit's session cookie |
| `ADMIN_TRUSTED_ORIGINS` | `https://<UI_HOST>,https://<AUTH_HOST>` | The origins its sign-in and admin checks trust |
| `SSO_HANDOFF_ISSUER` | `https://<AUTH_HOST>` | The kit, which signs the handoffs it is opened with |
| `SSO_HANDOFF_AUDIENCE_PREFIX`, `SSO_HANDOFF_APPLICATION_ID` | `devresponse-app`, `voice` | Its app in the kit's catalog |
| `CLIENT_IP_SOURCE` | `x-real-ip` | As on `kit` |
| `VOICE_PUBLIC_ORIGIN` | `https://<the edge's Railway domain>` | The Voice API its pages call |
| `VOICE_STORAGE_ORIGINS` | `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`, only with storage | Where its pages upload to and play from: its Content-Security-Policy allows exactly these |

## Other commands

| Command | What it does |
| --- | --- |
| `status <name>` | Each step's state and what the kit and the edge answer now; with `AUTH_HOST` and `UI_HOST`, what each host answers and its DNS records, with those Railway sees marked "in place" |
| `update <name>` | Brings a deployed prototype to this checkout's version ([Updating to a newer version](#updating-to-a-newer-version)) |
| `connect <name>` | Runs the `connect` step again, then deploys `kit`, `edge` and `runner` again and waits for them: after the kit's database was reset, or when the platform client was revoked |
| `template <name>` | Makes a Railway template ([The template](#the-template)) |
| `down <name> --yes` | Deletes the Railway project, its database and its volume. The local files stay. Without `--yes` it only says what it would delete |
| `reset <name> --yes` | Deletes the project and deploys it again from scratch under the same name ([Starting over, or a second instance](#starting-over-or-a-second-instance)). Without `--yes` it only says what it would delete |
| `keygen` | Prints a new Ed25519 private key in the form the kit's `API_JWT_PRIVATE_KEY` takes |

## The template

`bun infra/src/cli.ts prototype template <name>` makes a Railway template anyone in your workspace can deploy with one click:

1. It makes a second project, `<name>-template`, with the same services, and each secret written as the template function that makes a new value at deploy time (`${{secret(…)}}`), so the template holds no secret of yours. The prototype's own project isn't used, because a template made from it would copy its secrets.
2. It runs `railway templates create`, which is the dashboard's "Generate template" button. The template is an unpublished draft in your workspace's Templates page.
3. You open the draft, check each service and variable, and publish it privately or share its link. Keep the `<name>-template` project to regenerate the template later, or delete it in Railway's dashboard once the template is published.

Deploying from the template asks for three values Railway can't make:

- `SEED_ADMIN_EMAIL` on `kit-migrate`: the first super admin.
- `API_JWT_PRIVATE_KEY` on `kit`: paste the output of `bun infra/src/cli.ts prototype keygen`.
- Optionally the vendor keys on `edge`.

A template has no email, no hosts, so no Voice UI, and no storage. Nothing applies the definition file to a deployment made from it, so variables set by hand there stay: the kit's email on `kit` ([The kit's email](#the-kits-email)), then a redeploy of `kit`; Voice's storage, email, alerts and fallbacks on `edge`, where the runner reads them, then a redeploy of both.

Railway deploys the services, but the `connect` step is the CLI's. Until it runs, the kit and Voice both work but Voice can't look up an organization in the kit, and the kit mints no Voice tokens for the operator organization. To connect a template deployment by hand: sign in to the kit as the admin; in the administrator area, create an OAuth client with the scope `platform.voice.lookup` and copy its ID and secret; set `VOICE_OPERATOR_ORG_ID` (your organization's ID, from `GET /api/v1/me`) on `kit` and on `edge`, and `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET` on `edge`; then redeploy `kit`, `edge` and `runner`.

## How it stays deployable

The workflow `.github/workflows/prototype.yml` boots the whole prototype on every pull request, on every merge to `main` and every day:

- **The check** "Prototype boots kit and Voice on one Postgres", required on `main`, builds the Voice image, the Postgres image and both kit images, then starts them with the same services, variables and order as the Railway file (`infra/src/prototype-compose.ts` turns the definition into a Docker Compose file, with Railway's references resolved to local ports). It then checks that the kit is ready, that each Voice role answers as itself, that every migration finished, that `voice` can't open the kit's database, that the kit's cron jobs run, that `connect` registers Voice's platform client in the real kit, that the edge accepts a Voice token the kit minted and refuses a request without one, and that an app given a connector's address finds the kit to sign in at.
- **The unit tests** (`infra/test/prototype.test.ts`, `infra/test/prototype-guide.test.ts`, `toolchain/ci/test/prototype.test.ts`) hold the Railway file to the design: two databases, the parser with no database or key, no secret in the file, no nested reference, every variable a Voice role needs set or kept, and the deploy command's steps with a fake Railway CLI. They hold this guide to the code too: each variable each service gets is in [Every variable, by service](#every-variable-by-service), each line of the two files in steps 2 and 3, and each heading the deploy command points to is here. They run in `bun run check` with every other test.
- **Publishing.** After a merge to `main` passes, the workflow publishes the three images it built (`main-postgres`, `main-kit`, `main-kit-migrate`, and `sha-<commit>-…` tags), the same way `ci.yml` publishes `main-bun`. Railway follows the `main-` tags, so a prototype picks up a merge within a few hours, or at once with `railway redeploy`.
- **The Voice UI** isn't booted here: Railway builds it from devresponseapps, whose CI builds `app-voice`'s image the way Railway does, from the repository's root, and checks that it serves (its check "Voice UI image builds and serves"). The unit tests hold its settings to the kit's Option C table.
- **The kit's version.** The kit is built from the commit pinned in `infra/railway/prototype-kit.json`. The daily run builds the kit's `main` instead, and opens an issue, "The prototype stopped booting", when either run fails on `main`, so a kit change that breaks the prototype shows up the next day, before anyone moves the pin.

### Moving the kit

To take a newer kit: put the kit commit in `infra/railway/prototype-kit.json`, open a pull request (an integrator branch, `wp/int-…`), and merge it once the prototype check passes. The next publish gives Railway the new kit images. A kit change that needs a new variable needs a row in `kitSettings` (`infra/src/prototype.ts`) in the same pull request.

The Voice UI reads the kit's own sign-in tables, so it must match the kit's version (kit `docs/integration-satellite-apps.md` §5.3, "Coupling"). When devresponseapps syncs `app-voice` to a newer kit, move the pin to that kit commit too: until then the UI's readiness check reports the kit's schema as behind, and Railway doesn't put the new UI live.

### When the check fails

The job prints every service's log. The usual causes:

- A Voice package declared a new required variable: the edge or the runner refuses to start and names it. Give it a value in `voiceVariables` (`infra/src/prototype.ts`) or add it to the secrets the deploy makes (`PROTOTYPE_SECRETS`).
- A new kit migration or variable: see [Moving the kit](#moving-the-kit).
- A change to `infra/postgres/`: the Postgres image no longer runs `initdb/20-kit.sh` or the role rules changed.

### Postgres won't start: "could not locate a valid checkpoint record"

Two Postgres containers ran on the volume at once, usually while it was first being initialised, and overwrote each other's files. On a new prototype the volume holds nothing yet: open `postgres` → `postgres-data` → Settings → **Wipe volume**, run `railway redeploy --service postgres --yes`, and once it is Online run `up` again. Or start over with `reset <name> --yes`. `up` never deploys a second Postgres beside one that runs or starts: Postgres gets its image once, and is deployed again only when its deployment failed.

### `up` stops before an apply

`up` stops with "Railway's plan for this apply has changes up never makes, so nothing was applied", and lists them. An apply makes Railway's project match the definition, so it deletes what the definition doesn't have:

- **`Delete variable <service>.<NAME>`**: a variable added to a service in Railway by hand. Delete it there, or have it added to the definition (`infra/src/prototype.ts`), then run `up` again.
- **Anything else**, such as `Delete service <name>`: something added or changed in Railway by hand, such as a service. Undo it there, then run `up` again.

## Limits of the prototype

- **No backups.** `VOICE_BACKUPS=off`: nothing is archived, and the `wal_archive` and `backups` switches are off. Deleting the project or its volume loses everything but the files in R2.
- **Credentials are wrapped by a local key** (`CREDENTIALS_KEY_WRAPPER=local`, `NODE_ENV=prototype`), not AWS KMS. Store only test keys in it ([infra/QUESTIONS.md](../../infra/QUESTIONS.md) Q15).
- **One copy of most services.** The edge and the runner run two copies each, and a deploy starts new ones beside them. The kit, the UI, the parser and Postgres have one: while one of them is down, what needs it fails.
- **Test data only.** No real customer, phone number or production key, ever (AGENTS.md).
- **Each part is off until its settings are given:** the kit's email, Voice's storage, Voice's email, the alerts and the fallbacks. Until then the kit keeps its emails in its outbox, and the parts of Voice that need the others fail, with `doctor` and `up` saying which.
- **The Voice UI needs hosts on a domain of yours** ([The Voice UI](#the-voice-ui)), and moves the kit's sign-in there. It runs whatever devresponseapps `main` holds, which no check in this repository boots.
- **Not checked live yet.** CI boots the images exactly as Railway will, but some of Railway's own behaviour is only documented, not tested here: template functions in a deployed template, a cron service on an image, how quickly Railway follows a moved `main-` tag (infra QUESTIONS.md Q13), and, for the Voice UI, a custom host and a GitHub source made by the CLI on a service that has never deployed. The first real deploy should confirm them; record what it shows in Q15.
