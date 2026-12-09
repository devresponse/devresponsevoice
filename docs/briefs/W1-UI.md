# W1-UI: Voice UI shell and first screens

Wave 1, fifth batch. Ready: Wave 0 is merged and Check 0 passed, which built the generated client in the UI repository's toolchain (`STATUS.md`, "Check 0 evidence"); the kit's Voice changes are merged in the kit (W1-KIT, kit `main` at `254f42b`); and every route the first screens call is merged. Card: design section 20.5. This package is built in another repository, `devresponse/devresponseapps`, under that repository's own rules (AGENTS.md, "Other repositories"). Give the agent write access to `devresponseapps` and read access to this repository and to `devresponse/devresponsekit`.

```text
You are building work package W1-UI "Voice UI shell and first screens" for DevResponse Voice.
Repository: devresponse/devresponseapps, under its own rules (its README.md, and app-shared's
AGENTS.md and CONTRIBUTING.md). Branches: feat/voice-ui-<slug>, from main, one per pull request.
Read first: in devresponse/devresponsevoice, AGENTS.md ("API only", "Other repositories") and
docs/briefs/W1-UI.md; in its packages/contracts only the files listed under "What W1-UI reads" in
that brief; and design sections 10.8, 10.9 and 16 (its "Voice UI" and "API-only rule" rows) in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: app-voice/ and the vendored API client in devresponse/devresponseapps, and the workspace,
script and CI changes they need there. Write nothing in devresponse/devresponsevoice or
devresponse/devresponsekit. Need a change to the Voice API? Ask the integrator for a change request.
Build: app-voice, a copy of app-shared synced to DevResponse Kit's current head; the Voice token
from the kit's session grant, exchanged on the server, kept only in memory on the page and renewed
before it expires; @devresponse/voice-api-client as the only way to Voice data; the events stream
hook that drops repeated event IDs and invalidates TanStack Query; screens: live calls, call detail
with transcript and recording, messages, knowledge with uploads, document status and the extracted
text, agent settings, organization settings (backup number, safety-net mode, retention),
credentials, and the operator's vendors and failover.
Done when: lint proves that Voice screens import only the API client for Voice data; hooks and
screens are tested against the generated client with a mocked token; the end-to-end sign-in test of
design 16 is written, and passes against W1-KIT on staging once staging exists; the repository's
own CI passes.
Record anything the design doesn't answer in app-voice/QUESTIONS.md, choose the most conservative
reading, and flag it in the pull request.
```

## What W1-UI reads

| Read | For |
| --- | --- |
| `packages/contracts/spec/kit-token.json` in this repository: `endpoints.token`, `schemas.session_grant_request`, `schemas.token_response`, rule 7 (counting from 0) and `max_lifetime_seconds` | The session grant: `grant_type` `session`, the kit session cookie's value as `session_token`, `organization_id`, and `resource`, the Voice API's origin followed by `/v1`; a token lives at most 15 minutes; an impersonated session gets `invalid_grant` |
| `packages/contracts/src/events.ts`, only the event names and each payload's IDs | Which events invalidate which queries |
| `packages/api-client` on `main` of this repository (the merge bot regenerates it after every merge) | The client you vendor (below), with every route and schema the screens use |
| In `devresponse/devresponsekit` at `main`: `docs/configuration.md`, "DevResponse Voice" and "Connecting Voice, step by step"; `docs/integration-satellite-apps.md`, §5.2 "Option C configuration" | What Yuri sets up on the kit and the Voice UI before the staging test, and what your README points to |
| In `devresponse/devresponseapps`: `kit-sync/REPORT.md` | How the satellites were synced with the kit before, file by file, and the recorded sync point (kit `50b59f5`) |

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `feat/voice-ui-<slug>`, from `main` (app-shared's CONTRIBUTING.md, "Branch & PR workflow"). A suggested order: `app-voice` as a copy of `app-shared` synced to the kit's head, in the workspace and CI, with nothing of Voice yet; then the vendored client, the token and the lint rule; then the events hook; then the screens, a few per pull request; then the end-to-end test.
- **The app.** `devresponseapps` @ `6580f47` is a pnpm workspace of three satellites (`pnpm-workspace.yaml`), kept identical by `scripts/sync-apps.mjs` from `app-standalone`. `app-voice` starts as a copy of `app-shared` (option C: the kit's shared session cookie and `auth` schema; design 10.9 "Layers"), is not one of that script's targets, and is synced to the kit's head, `devresponsekit` `main` at `254f42b`, which is 42 commits past the satellites' recorded sync point `50b59f5`, including the ten `voice.*` permissions. Bring over what the kit changed in the files a satellite keeps, as `kit-sync/REPORT.md` did, and log it in that report's sync log for `app-voice`. The workspace installs a hoisted `node_modules` (`.npmrc`): if `app-voice` needs newer versions than the other apps (the kit's head is on Next.js 16.4.6, `app-shared` on 16.3.8), check that every app still typechecks, tests and builds. A version published less than 24 hours ago is refused (`.npmrc`, `minimum-release-age`).
- **Screens.** Under `app-voice/src/app/[locale]/(secure)/app/voice/**` (10.8, 10.9), in the kit's shell, components, data grid and 8 languages: add each new string to all 8 catalogs. The organization screens use `/v1`; the operator screens use `/v1/ops`, and appear only when the token carries `voice.ops.read`, which the kit gives only for DevResponse's own organization (`VOICE_OPERATOR_ORG_ID`). Show Voice menus from the token's scope, which is what the API enforces (10.9 "Permissions"). What each screen calls, all in the client:
  - live calls: `GET /v1/calls`, kept current by `call.*` events;
  - call detail: `GET /v1/calls/{id}` with its transcript, `GET /v1/calls/{id}/recording` (a short-lived signed URL), archive and delete;
  - messages: `GET /v1/messages`, `PATCH /v1/messages/{id}`. A message whose `source` is `voicemail` came from the safety net and has no call (contracts QUESTIONS.md Q266): show it as a voicemail. No route plays a voicemail's recording yet; Yuri decides whether one comes;
  - knowledge: the upload steps of 10.9 "Signed uploads" (`POST /v1/uploads`, the `PUT` straight to storage, `POST /v1/uploads/{id}/complete`, `POST /v1/knowledge/documents`), the document list and status from `knowledge_document.*` events, the extracted text (`…/text`), the file (`…/file`), reprocess, delete, and the deletion's progress (`GET /v1/deletions/{id}`);
  - agent settings: `/v1/agents` and `/v1/agents/{id}`, with a greeting upload (kind `greeting`);
  - organization settings: `GET` and `PATCH /v1/org` (backup number, safety-net mode, recording and transcript retention). The API refuses outbound settings under `DR-Act-As`; show its problem+json field errors as the final word (10.9 "Forms");
  - credentials: `/v1/credentials` and its `openai`, `twilio`, `verify` and delete routes. The API shows only a key's last 4 characters;
  - operator: `GET /v1/ops/vendors` and its `failover`, `switch-back` and `prepare` actions per dependency, with `vendor.*` events from `/v1/ops/events/stream`.
- **The token** (`docs/briefs/QUESTIONS.md` Q29). The Voice UI's server reads the kit session cookie's value and the active organization (`src/lib/active-org.server.ts` in `app-shared`), and calls the kit's `POST /api/v1/auth/token` with the session grant (`resource` is `<Voice API origin>/v1`). Server Components use the token for the first render; the page gets it, keeps it only in memory (never in storage or a cookie), and asks the Voice UI's server for a new one before it expires, through a server action or a same-origin route that refuses cross-site requests. An `invalid_grant` (an expired session, an impersonated session, a user who isn't an active member) shows a message and no Voice data, never a retry loop.
- **The client** (`docs/briefs/QUESTIONS.md` Q28). `@devresponse/voice-api-client` is private and generated on Voice's `main`, so vendor it: a workspace package holding a byte-for-byte copy of `packages/api-client/package.json` and `packages/api-client/src/` from one commit of Voice's `main`, a pin file with that commit and each file's SHA-256, and a script that copies a new commit and checks the hashes, which CI runs. Leave out Voice's `tsconfig.json`, which extends a file only Voice has. Check 0 built that same package in a copy of this workspace with `app-shared`'s TypeScript settings and `next build`, with no `transpilePackages`. CI's `pnpm -r exec vitest run tests/unit tests/component` runs in every workspace package: keep it to the apps.
- **The lint rule** (10.8 "How it is enforced"). In `app-voice`'s `eslint.config.mjs`, for the Voice screens and the code only they use: `no-restricted-imports` allows `@devresponse/voice-api-client` and refuses every other `@devresponse/voice-*` package, `kysely`, `pg`, and the app's own database modules (`@/db/*`); and `react/no-danger` refuses raw HTML (10.9 "Accepted risk of option C"). A test proves the rule fails on each kind of import.
- **The events stream** (10.9 "Live events stream"). A fetch-based reader (`EventSource` can't send the `Authorization` header) for `GET /v1/events/stream`, and `/v1/ops/events/stream` on operator screens. It reconnects with the last ID it received as `Last-Event-ID`, never the highest; IDs can arrive out of numeric order and an event can arrive twice after a reconnect, so it drops an ID it already has (Yuri, 9 December 2026). The stream closes when the token expires: reconnect with a fresh one. A comment arrives every 15 seconds; treat a longer silence as a dropped connection. Each event invalidates the queries it affects.
- **Content Security Policy.** `app-shared`'s `src/proxy.ts` allows `connect-src` only to itself and Sentry. The page calls the Voice API, puts uploads straight to storage and plays recordings from signed URLs: allow the Voice API's origin and the storage hosts in `connect-src` and `media-src`, from settings, and nothing wider. CORS on the Voice API allows only the Voice UI's origin (`VOICE_UI_ORIGIN` in Voice's `packages/api-kit/src/env.ts`).
- **Tests.** Unit and component tests with Vitest, as the satellites run them (`tests/unit`, `tests/component`), against the vendored client with a mocked fetch and a made-up token: the token's renewal and its refusal, the stream's reconnect, dropped repeats and invalidation, and each screen's states. The end-to-end test (Playwright, as `app-shared` has it) covers design 16 "Voice UI": sign in on the kit and land in the Voice UI with no extra step, get a Voice token, see only the user's organization; a user without `voice.*` sees no Voice menus and gets 403 from the API; an impersonated session gets no Voice token. It runs against staging with network access limited to the kit's, the Voice UI's and the Voice API's origins (10.8). Staging doesn't exist yet (STATUS.md, H1): write the test now; it runs in Check 1.
- **Deployment.** A Docker container on Railway, under the kit's parent domain, in the same region as the kit's Neon database (10.9 "Layers"), from the Dockerfile `app-shared` already has. Put the settings it needs in `app-voice/README.md` and `.env.example`; Yuri creates the service and its variables (H1), following the kit's "Connecting Voice, step by step". A merge to `devresponseapps` deploys nothing today (`README.md`, "Deployable, not deployed").
- **Secrets.** Never commit a key, a session cookie or a real phone number. Build any made-up token in tests at run time; `devresponseapps` runs gitleaks on every pull request.
