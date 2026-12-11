# Deploying the prototype to Railway

The prototype is DevResponse Kit and DevResponse Voice in **one Railway project**, with one Postgres 18 container holding both databases. It is for demos and for trying the product end to end with test data. It is not staging and not production: those stay as the design and [infra/runbook.md](../../infra/runbook.md) describe them (Railway for Voice, Vercel and Neon for the kit).

One command deploys it, from a checkout of this repository (the same commands work in PowerShell on Windows):

```sh
bun install                                   # once, at the repository root, and after each pull
bun infra/src/cli.ts prototype init demo      # writes .env.prototype-demo and its secrets file
# set ADMIN_EMAIL in .env.prototype-demo, and optionally the kit's email ("6. Email")
# and the kit's and the Voice UI's hosts, AUTH_HOST and UI_HOST ("7. The Voice UI")
bun infra/src/cli.ts prototype doctor demo    # checks the tools, the files and the images
bun infra/src/cli.ts prototype up demo        # makes the project and deploys everything
```

## What runs

Every service runs an image CI built, booted and published (`.github/workflows/prototype.yml`), except the Voice UI, which Railway builds itself and which runs only when the settings name its host and the kit's, on a domain of yours ("7. The Voice UI").

| Service | Image | What it does |
| --- | --- | --- |
| `postgres` | `ghcr.io/devresponse/devresponsevoice:main-postgres` | Voice's Postgres 18 image (`infra/postgres/`), with a volume at `/var/lib/postgresql`. Its first start makes two databases: `voice`, owned by the role `voice`, and `kit`, owned by the role `kit` (`infra/postgres/initdb/20-kit.sh`). Backups are off. No public domain and no TCP proxy |
| `kit-migrate` | `…:main-kit-migrate` | The kit's build stage. Runs the kit's migrations and seed, which makes the first super admin, then exits. Runs again on every deploy and changes nothing the second time |
| `kit` | `…:main-kit` | The kit's own production Docker image (its `Dockerfile`, stage `runner`): the admin console, sign-in, organizations and the token endpoint Voice trusts. Public |
| `kit-cron` | `…:main-kit` | Calls the kit's two daily jobs at 08:00 UTC (the outbox drain and the MCP registration reaper), which Vercel's cron runs in production |
| `edge` | `…:main-bun` | Voice's public API, `/v1` and `/v1/ops`, and the vendors' webhooks. Its pre-deploy runs Voice's migrations. Public |
| `runner` | `…:main-bun` | Voice's jobs and calls. Private |
| `parser` | `…:main-bun` | Opens uploaded files. Gets no database URL and no key. Private |
| `voice-ui` | built by Railway from `devresponse/devresponseapps`, `app-voice/Dockerfile` on `main` | Only with `AUTH_HOST` and `UI_HOST` set. The Voice UI, `app-voice`: the kit's side app for Voice (Option C), on the kit's database, sign-in and session, at `https://<UI_HOST>`. Its pages call Voice's API with tokens the kit mints. Public |

### Two databases on one server

The design keeps Voice's data and the kit's data in two databases that never connect to each other (design 6.4, NF-15). The prototype keeps that rule on one server:

- The kit logs in as `kit` and the Voice services as `voice`. Neither role is a superuser, and each database is closed to `PUBLIC`, so `voice` can't connect to `kit` and `kit` can't connect to `voice`. CI checks this on every pull request.
- Voice still reaches people and organizations only through the kit's tokens and its `/api/v1`, over Railway's public domains, exactly as in production.
- The kit's database gets the extensions its migrations expect (`vector`, `pg_trgm`, `pgcrypto`) when it is made, because the `kit` role can't create them.

The only shared things are the server process, its volume and the superuser, whose password stays in Railway.

## Before you start

1. **A Railway account** with a workspace where you may make projects. The Hobby plan is enough for one prototype.
2. **The Railway CLI**, version 5.70 or later: `npm install --global @railway/cli@latest` (run it again to update an older one; `doctor` checks the version). Sign in with `railway login`, or set `RAILWAY_API_TOKEN` to an account token for a machine without a browser.
3. **This repository and Bun 1.4**, with `bun install` run at its root, and again after each `git pull`. The commands and the definition file import the workspace's packages, which only `bun install` links: without it, a command stops with "The repository's packages aren't installed", or, on older checkouts, `Cannot find module '@devresponse/voice-db'`.
4. **Node 24** on `PATH` (`.node-version`). The Railway CLI runs the definition file with Node's type stripping, so `apply` fails without it. `doctor` checks the version.
5. **The images.** CI publishes them from `main` after the prototype check passes. `doctor` checks that each tag exists.

Nothing else is needed: no AWS account, no Neon, no Vercel, no GitHub token. The Voice UI needs two more things, and only it: DNS records for its host and the kit's, and Railway's access to the apps repository ("7. The Voice UI").

**On Windows**, run the commands in PowerShell from the repository root. The deploy command finds the Railway CLI whether npm installed it (`railway.cmd`) or another installer did (`railway.exe`). The secrets file's owner-only mode is a Linux and macOS permission; on Windows, keep the checkout in a folder only you can read.

## Deploying

### 1. `init`: the two local files

`bun infra/src/cli.ts prototype init <name>` writes two files at the repository's root. Git ignores both (`.env.*`).

- **`.env.prototype-<name>`**, the settings, with no secret:
  - `PROJECT_NAME`: the Railway project's name. Short, lower case.
  - `RAILWAY_WORKSPACE`: optional, the workspace to make it in.
  - `ADMIN_EMAIL`: the kit's first super admin. Required.
  - `EMAIL_PROVIDER`, `EMAIL_FROM`, `MAILGUN_DOMAIN`, `MAILGUN_BASE_URL`: optional, the kit's email ("6. Email"). Empty, the kit sends no email.
  - `AUTH_HOST`, `UI_HOST`: optional, the hosts the kit and the Voice UI run at, such as `dev-auth.devresponse.com` and `dev-voice.devresponse.com` ("7. The Voice UI"). Empty, there is no Voice UI and the kit stays on Railway's domain.
- **`.env.prototype-<name>.secrets`**, mode 600:
  - The operator's OpenAI and Twilio keys, all optional (below).
  - `RESEND_API_KEY` or `MAILGUN_API_KEY`: the API key of the kit's email provider, if it has one.
  - Every password and key the services need. `up` makes them on its first run and writes them here, so a later run sets the same values. Keep the file: it holds the admin's password and the only copy of the platform client's secret outside Railway.

You can keep several prototypes side by side under different names.

### 2. `doctor`: check before making anything

`bun infra/src/cli.ts prototype doctor <name>` checks the Railway CLI and your sign-in, Node, `bun install`, `ADMIN_EMAIL`, the vendor keys, the kit's email, `AUTH_HOST` and `UI_HOST`, and the four published images. It changes nothing. Fix each line it marks `FIX`.

### 3. `up`: make and deploy the project

`bun infra/src/cli.ts prototype up <name>` runs these steps in order and records each one in `.env.prototype-<name>.state.json`:

| Step | What it does |
| --- | --- |
| `project` | `railway init`: a new project, with one environment, `production` |
| `link` | Links the checkout to it, so the next steps act on it |
| `apply` | `railway config apply --file infra/railway/prototype.ts`: the seven services, the volume, the health checks and every variable, but no service gets its image yet (`PROTOTYPE_SOURCES` empty), so Railway deploys nothing. Railway deploys a service as soon as it has an image, so this way nothing starts before its domain, its secrets and what it needs are there. On this step `up` makes the secrets and hands them to the file in the environment (`PROTOTYPE_VALUES`); an apply without it keeps every secret as Railway holds it |
| `secrets` | Makes the missing secrets, writes them to the secrets file, and sets each one in Railway with `railway variable set --stdin`, so no secret is ever on a command line or in a log |
| `domains` | A Railway domain for `kit` (port 3000) and for `edge` (port 8080) |
| `deploy` | Gives the services their images in waves, with one more apply per wave, and waits for each wave to deploy well before the next: `postgres` and `parser`, then `kit-migrate` (the kit's migrations and seed; its pre-deploy command waits until Postgres accepts connections), then `kit` (its health check needs the migrations) |
| `connect` | Waits until the kit answers on its domain, then connects Voice to it: signs in as the admin, reads the operator organization, registers Voice's platform client (`platform.voice.lookup`), and sets the client's ID and secret on `edge` and `VOICE_OPERATOR_ORG_ID` on `kit` and `edge`, without a deploy |
| `voice` | Gives `edge` and `runner` their image, so they start with all of that, and deploys `kit` again, which reads `VOICE_OPERATOR_ORG_ID` only when it starts. Then `kit-cron` gets its image |
| `ready` | Waits, up to 20 minutes, until the kit answers `/api/health/ready` and the edge answers `/healthz` on their domains |
| `ui` | Only with `AUTH_HOST` and `UI_HOST` set, and after "Your changes" below: the Voice UI ("7. The Voice UI") |
| Your changes | Not a step: on every run, once the steps above are done, `up` compares the vendor keys and the kit's email in the two files with what it last set (the state file keeps a fingerprint of each, not the values). If either changed, it sets them and deploys again only the services that read them: `edge` and `runner` for the vendor keys, `kit` for the email |

So each service deploys once, and the kit twice, each time with everything it needs. Railway runs at most 3 deployments at once in a Hobby workspace (10 on Pro) and queues the rest, so no wave starts more than 3. If Railway starts no deployment for a service within 90 seconds of giving it its image, `up` starts one (`railway redeploy --from-source`). A wave waits up to 15 minutes; a health check that never passes fails its deployment after 5 minutes. If a step stops halfway, running `up` again waits for the deployments that are under way and deploys again only those that failed.

At the end it prints the kit's URL (the admin console), the Voice API's URL, the OpenAI webhook URL and, with `AUTH_HOST` and `UI_HOST` set, the Voice UI's URL and any DNS record still missing.

If a step fails, `up` stops and says what failed. Fix it and run `up` again: finished steps are skipped. `--dry-run` prints what each step would run and changes nothing.

To change a vendor key, the kit's email or the Voice UI's hosts later, edit the file and run `up` again. A prototype deployed before `up` kept these fingerprints counts as changed once: its next `up` sets both and deploys `kit`, `edge` and `runner` again.

### 4. Sign in

Open the kit's URL and sign in as `ADMIN_EMAIL` with `SEED_ADMIN_PASSWORD` from the secrets file. With `AUTH_HOST` set, that is `https://<AUTH_HOST>`, such as `https://dev-auth.devresponse.com`, and only there. You are the operator organization's super admin. Make test organizations and people there, then call Voice's API with a token the kit mints for a session (`POST /api/v1/auth/token`, grant `session`, resource `https://<edge domain>/v1`).

Use **Sign in**, not **Sign up**: the admin's account exists and is verified already. Signing up with an address that has an account shows the same "verify your email" page as a new sign-up and sends nothing, by design (the kit never says which addresses have accounts). People you make in the kit as the admin (**Users → New user**, with the status **Active**) are verified, and sign in with the password you give them, with or without email. People who sign up themselves need the verification email, so they need "6. Email".

Without `AUTH_HOST` and `UI_HOST`, the prototype is the kit's admin console and Voice's API. The Voice UI needs hosts on a domain of yours: "7. The Voice UI".

### 5. Calls (optional)

With empty vendor keys the edge and the runner get placeholder values: every service starts, the API works and nothing reaches OpenAI or Twilio, so no call connects. To make calls, put the operator's test keys in the secrets file (an isolated OpenAI project and a Twilio test account, never production keys), and run `up` again: it sets them on `edge` and deploys `edge` and `runner` again. Set the OpenAI project's webhook to the URL `up` printed. `infra/runbook.md`, "Before the first deploy", says what each key is.

### 6. Email (optional)

Without an email provider the kit runs in its outbox-only mode: every email (email verification, password reset, invitation) is written to its outbox and never sent, though its pages still say "we've sent you a link". The links aren't readable there either, because the kit stores a copy with each one-time link removed. Signing in with a password works without email ("4. Sign in").

The kit sends with Resend or Mailgun. To turn it on:

1. **An account and a sender.** Verify a domain you own with the provider (DNS records it gives you), and pick a sender on it, such as `DevResponse <no-reply@your-domain>`. The kit refuses a sender on `localhost`, `example.com`, a `.test` domain or any other reserved name, and then doesn't start, so `doctor` and `up` check it first with the kit's own rule. For a first test without a domain, Resend's `onboarding@resend.dev` works, but Resend delivers it only to the address of your own Resend account and refuses every other recipient.
2. **An API key** that can send, made for the prototype alone, never a production key.
3. **The settings file:** `EMAIL_PROVIDER=resend` (or `mailgun`) and `EMAIL_FROM=<the sender>`. For Mailgun also `MAILGUN_DOMAIN=<the sending domain>`, which the sender must be on, and `MAILGUN_BASE_URL=https://api.eu.mailgun.net` for an account in Mailgun's EU region.
4. **The secrets file:** `RESEND_API_KEY=<key>` (or `MAILGUN_API_KEY`).
5. **`doctor`, then `up`.** On a new prototype the email is there from the start. On one that runs, `up` sets the key on `kit` with `railway variable set --stdin`, applies the definition file, which now gives `kit` its `EMAIL_PROVIDER` and `EMAIL_FROM`, and waits for the kit to deploy again with them.

The settings reach Railway only through the deploy command: the provider and the sender in the definition file's environment (`PROTOTYPE_EMAIL`), the key on standard input like every secret. Railway's apply removes a variable the file doesn't declare, so an email variable set by hand on `kit` goes at the next apply: put them in the files. To turn the email off, empty `EMAIL_PROVIDER` and run `up` again. An apply that removes variables, as turning the email off or switching its provider does, is one the Railway CLI (5.70 and later) refuses unless told it is meant (`--confirm-destructive`); `up` says so on those applies only.

To check it, sign in as the admin and open **Email outbox** (under Communication). **Send test email** there sends one at once. Each email in the list is Sent, Pending (tried again by the daily outbox drain), Failed, or Logged (kept only, with no provider), and its page shows the provider's error. A `403` from Resend means the sender's domain isn't verified, or `onboarding@resend.dev` was sent to someone other than you.

### 7. The Voice UI (optional)

The Voice UI is `app-voice` from `devresponse/devresponseapps`, the kit's side app for Voice, deployed as it is: built by its own `Dockerfile`, set up with the kit's settings for an Option C side app (kit `docs/integration-satellite-apps.md` §5.2), and connected to the kit as the kit's `docs/configuration.md`, "Connecting Voice, step by step", says. It has no sign-in of its own: it reads the kit's session cookie. So the kit and the UI must be on two hosts directly under one domain of yours, which the cookie then covers, and it can't be Railway's: `up.railway.app` is a public suffix, which no browser lets a cookie cover. `AUTH_HOST` is the host people sign in at: the kit, with its sign-in and admin console. `UI_HOST` is the UI's. The hosts are (Yuri, 11 December 2026):

| | `AUTH_HOST`: the kit, sign-in and admin | `UI_HOST`: the Voice UI |
| --- | --- | --- |
| Dev, this prototype | `dev-auth.devresponse.com` | `dev-voice.devresponse.com` |
| Production | `auth.devresponse.com` | `voice.devresponse.com` |

The prototype's own Voice API stays on its Railway domain. Production's Voice API is at `api.voice.devresponse.com` (Yuri, 11 December 2026; `infra/railway/project.ts`, infra QUESTIONS.md Q5).

What it needs:

1. **Access to the domain's DNS**, here `devresponse.com`'s.
2. **Railway's access to `devresponse/devresponseapps`.** The repository is private, so Railway builds the UI from GitHub (a private image needs Railway's Pro plan). Give Railway's GitHub app, **Railway App**, access to it: in GitHub, the `devresponse` organization's settings → GitHub Apps → Railway App → Configure → Repository access. The Railway account that runs `up` must be connected to GitHub (Railway's account settings).
3. **`app-voice/Dockerfile` on `main` that builds from the repository's root**, as Railway builds it (devresponseapps #47).

Then:

1. Set both hosts in `.env.prototype-<name>`:

   ```sh
   AUTH_HOST=dev-auth.devresponse.com
   UI_HOST=dev-voice.devresponse.com
   ```

   Lower case, with no `https://`, port, path or trailing dot, and both directly under the same domain. `doctor` checks them, and refuses a reserved name (`example.com`, `.test`, `localhost`), a domain its host shares with all its customers (`up.railway.app`, `vercel.app` and the like), and two hosts under different domains. A settings file made before these two has a `DOMAIN` line instead, and one set up on 11 December may say `KIT_HOST`, the first name of `AUTH_HOST`: `up` refuses either while it holds a value, and says what to set. Delete the old line, or leave it empty.
2. Run `up`. On a prototype that runs already, its `ui` step:
   - Applies the definition file with the hosts, and Railway deploys `kit`, `edge` and `runner` again. The kit's own URL and the issuer of its handoffs become `https://<AUTH_HOST>`, and its cookie's domain the domain both hosts are under (`.devresponse.com`); `UI_HOST` becomes the only host a side app may be registered at (`SSO_ALLOWED_ORIGIN_SUFFIXES`, which the kit matches as the host itself or a host under it); and the kit gets a key that signs handoffs (`SSO_HANDOFF_PRIVATE_KEY`, made and kept in the secrets file like every secret). The edge and the runner learn the kit's new origin (`KIT_URL`, which Voice checks the kit's tokens against) and the UI's origin (`VOICE_UI_ORIGIN`, the one origin the edge's CORS allows). The apply also makes the `voice-ui` service, still without a source.
   - Adds `AUTH_HOST` to `kit` and `UI_HOST` to `voice-ui` in Railway, and prints the DNS records each needs.
   - Gives `voice-ui` its source, so Railway builds the UI from GitHub and deploys it. The first build takes several minutes; the step waits up to 30.
   - Registers the UI in the kit's app catalog, as "Connecting Voice" step 4 says: enterprise app `voice`, origin `https://<UI_HOST>`, audience `devresponse-app:voice`, status available. The kit's app switcher lists it.

   On a new prototype the first apply has the hosts already, so the kit starts on its host, and `ui` does only the last three. A prototype deployed with `DOMAIN` had the kit at `kit.<DOMAIN>` and the UI at `voice.<DOMAIN>`: `up` moves them to the new hosts, as for any change of hosts (below).
3. **Add the DNS records** `up` printed, at the domain's DNS provider: for each host a `CNAME` to the target Railway names, and a `TXT` record that proves the host is yours. For the dev hosts they go in the `devresponse.com` zone: `CNAME` records named `dev-auth` and `dev-voice`, and `TXT` records named `_railway-verify.dev-auth` and `_railway-verify.dev-voice`. Railway then issues each host's certificate, usually within an hour of the records resolving. With Cloudflare, make the `CNAME`s DNS only (grey cloud), and Railway issues the certificates; if you proxy them, set SSL/TLS to Full, not Full (Strict) (Railway's "Working with domains").
4. `status <name>` shows each host's records and whether Railway sees them. Once they are in place, open `https://dev-auth.devresponse.com` and sign in, then open `https://dev-voice.devresponse.com`, or pick DevResponse Voice in the kit's app switcher.

What changes with it:

- **Sign in only at `https://<AUTH_HOST>`.** The kit's cookie is now for the hosts' domain, so no browser keeps a session on the kit's Railway domain, and the kit trusts only its own origin.
- **Add the records at once.** Until they resolve and the certificates are issued, no browser can sign in, and Voice refuses the kit's tokens, because it reads the kit's keys from `https://<AUTH_HOST>` (`KIT_URL`). The deploy command goes on working: it reaches the kit on its Railway domain.
- **One session for both.** The UI is signed in whenever the kit is, as the same user, with the same permissions; signing out of either signs out of both.
- **The cookie covers all of `devresponse.com`.** Every site under it receives the kit's session cookie: production's hosts, and any site a third party runs there (a help center or a marketing site, say), so keep those on another domain. A kit on production's hosts has the same cookie domain and sets a cookie of the same name, so one browser is signed in to only one of the two kits at a time, and signing in to one signs out of the other: use a browser profile of its own for the dev deployment. The kit's production deployment is on `devresponse.ca` today, so this starts once production moves to `auth.devresponse.com`.
- **The UI follows devresponseapps `main`.** Railway builds and deploys it again after each merge there that changes what its image is built from (the service's watch paths: `app-voice/`, `vendor/` and the workspace's root files, such as `package.json` and `pnpm-lock.yaml`), as the other services follow their `main-` tags.
- **Changing `AUTH_HOST` or `UI_HOST`** moves both again: `up` deletes the old hosts, adds the new ones and prints their records, and updates the app's entry in the kit. Remove the old records yourself.
- **Emptying them is refused,** because the kit's moved settings and the UI can't be undone by an apply. Set them again, or `reset` to start over without the UI.
- **`reset`** makes a new project, whose hosts need new records: `up` prints them, to replace the old ones.
- **Each deployment needs hosts of its own.** A host's DNS records point at one Railway service, so production's hosts, or a second prototype's, can't be the dev deployment's too.
- Railway's Hobby plan allows 2 custom domains per service. The prototype uses one on `kit` and one on `voice-ui`.
- The template has no hosts, so no Voice UI.

## Other commands

| Command | What it does |
| --- | --- |
| `status <name>` | Each step's state and what the kit and the edge answer now; with `AUTH_HOST` and `UI_HOST`, what each host answers and its DNS records, with those Railway sees marked "in place" |
| `connect <name>` | Runs the `connect` step again, then deploys `kit`, `edge` and `runner` again and waits for them: after the kit's database was reset, or when the platform client was revoked |
| `template <name>` | Makes a Railway template (below) |
| `down <name> --yes` | Deletes the Railway project, its database and its volume. The local files stay. Without `--yes` it only says what it would delete |
| `reset <name> --yes` | Wipes the deployment and deploys it again from scratch under the same name: deletes the Railway project with every service, database and volume, then runs `up`, which makes a new project. The settings, the passwords and the operator keys are kept, so the admin signs in with the same password; the kit's platform client and the Voice UI's app entry are registered again. With `AUTH_HOST` and `UI_HOST`, the new project's hosts need new DNS records ("7. The Voice UI"). Without `--yes` it only says what it would delete |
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

A template has no email, and no domain, so no Voice UI. To give a deployment made from it one, add `EMAIL_PROVIDER`, `EMAIL_FROM` and the provider's key (and, for Mailgun, `MAILGUN_DOMAIN`) on `kit` in Railway's dashboard, as "6. Email" describes, then redeploy `kit`. Nothing applies the definition file to a template deployment, so these stay.

Railway deploys the services, but the `connect` step is the CLI's. Until it runs, the kit and Voice both work but Voice can't look up an organization in the kit, and the kit mints no Voice tokens for the operator organization. To connect a template deployment by hand: sign in to the kit as the admin; in the administrator area, create an OAuth client with the scope `platform.voice.lookup` and copy its ID and secret; set `VOICE_OPERATOR_ORG_ID` (your organization's ID, from `GET /api/v1/me`) on `kit` and on `edge`, and `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET` on `edge`; then redeploy `kit`, `edge` and `runner`.

## How it stays deployable

The workflow `.github/workflows/prototype.yml` boots the whole prototype on every pull request, on every merge to `main` and every day:

- **The check** "Prototype boots kit and Voice on one Postgres", required on `main`, builds the Voice image, the Postgres image and both kit images, then starts them with the same services, variables and order as the Railway file (`infra/src/prototype-compose.ts` turns the definition into a Docker Compose file, with Railway's references resolved to local ports). It then checks that the kit is ready, that each Voice role answers as itself, that every migration finished, that `voice` can't open the kit's database, that the kit's cron jobs run, that `connect` registers Voice's platform client in the real kit, and that the edge accepts a Voice token the kit minted and refuses a request without one.
- **The unit tests** (`infra/test/prototype.test.ts`, `toolchain/ci/test/prototype.test.ts`) hold the Railway file to the design: two databases, the parser with no database or key, no secret in the file, no nested reference, every variable a Voice role needs set or kept, and the deploy command's steps with a fake Railway CLI. They run in `bun run check` with every other test.
- **Publishing.** After a merge to `main` passes, the workflow publishes the three images it built (`main-postgres`, `main-kit`, `main-kit-migrate`, and `sha-<commit>-…` tags), the same way `ci.yml` publishes `main-bun`. Railway follows the `main-` tags, so a prototype picks up a merge within a few hours, or at once with `railway redeploy`.
- **The Voice UI** isn't booted here: Railway builds it from devresponseapps, whose CI builds `app-voice`'s image the way Railway does, from the repository's root, and checks that it serves (its check "Voice UI image builds and serves"). The unit tests hold its settings to the kit's Option C table.
- **The kit's version.** The kit is built from the commit pinned in `infra/railway/prototype-kit.json`. The daily run builds the kit's `main` instead, and opens an issue, "The prototype stopped booting", when either run fails on `main`, so a kit change that breaks the prototype shows up the next day, before anyone moves the pin.

### Moving the kit

To take a newer kit: put the kit commit in `infra/railway/prototype-kit.json`, open a pull request (an integrator branch, `wp/int-…`), and merge it once the prototype check passes. The next publish gives Railway the new kit images. A kit change that needs a new variable needs a row in `kitSettings` (`infra/src/prototype.ts`) in the same pull request.

The Voice UI reads the kit's own sign-in tables, so it must match the kit's version (kit `docs/integration-satellite-apps.md` §5.3, "Coupling"). When devresponseapps syncs `app-voice` to a newer kit, move the pin to that kit commit too: until then the UI's readiness check reports the kit's schema as behind, and Railway doesn't put the new UI live.

### When the check fails

The job prints every service's log. The usual causes:

- A Voice package declared a new required variable: the edge or the runner refuses to start and names it. Give it a value in `voiceVariables` (`infra/src/prototype.ts`) or add it to the secrets the deploy makes (`PROTOTYPE_SECRETS`).
- A new kit migration or variable: see "Moving the kit".
- A change to `infra/postgres/`: the Postgres image no longer runs `initdb/20-kit.sh` or the role rules changed.

### Postgres won't start: "could not locate a valid checkpoint record"

Two Postgres containers ran on the volume at once, usually while it was first being initialised, and overwrote each other's files. On a new prototype the volume holds nothing yet: open `postgres` → `postgres-data` → Settings → **Wipe volume**, run `railway redeploy --service postgres --yes`, and once it is Online run `up` again. Or start over with `reset <name> --yes`. `up` never deploys a second Postgres beside one that runs or starts: Postgres gets its image once, and is deployed again only when its deployment failed.

## Limits of the prototype

- **No backups.** `VOICE_BACKUPS=off`: nothing is archived, and the `wal_archive` and `backups` switches are off. Deleting the project or its volume loses everything.
- **Credentials are wrapped by a local key** (`CREDENTIALS_KEY_WRAPPER=local`, `NODE_ENV=prototype`), not AWS KMS. Store only test keys in it ([infra/QUESTIONS.md](../../infra/QUESTIONS.md) Q15).
- **One copy of each service.** Deploys restart services instead of overlapping them, so a call in progress during a deploy drops.
- **Test data only.** No real customer, phone number or production key, ever (AGENTS.md).
- **The kit's email** is off until you give it a provider ("6. Email"): until then invitations, password resets and verification emails are kept in the kit's outbox, not sent. Sign-in with a password works.
- **The Voice UI needs hosts on a domain of yours** ("7. The Voice UI"), and moves the kit's sign-in there. It runs whatever devresponseapps `main` holds, which no check in this repository boots.
- **Not checked live yet.** CI boots the images exactly as Railway will, but some of Railway's own behaviour is only documented, not tested here: template functions in a deployed template, a cron service on an image, how quickly Railway follows a moved `main-` tag (infra QUESTIONS.md Q13), and, for the Voice UI, a custom host and a GitHub source made by the CLI on a service that has never deployed. The first real deploy should confirm them; record what it shows in Q15.
