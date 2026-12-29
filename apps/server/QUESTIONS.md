# Questions: F4 server

Questions the design didn't answer while building the composition root, with the reading chosen (AGENTS.md rule 9). The API's own questions are in packages/api-kit/QUESTIONS.md.

### Q1. What do the conventional files export?

**Design.** AGENTS.md rule 4: "`routes.ts` exports an `OpenAPIHono`", "`jobs.ts` exports job definitions", "`env.ts` exports a Zod schema". Not under which names.

**Reading.** `src/routes.ts` exports `routes` (or a default export), made with api-kit's `createRouter()`; `src/jobs.ts` exports `jobs`. `src/env.ts` follows core: `export const env = defineEnv({ roles, vars })` (core config.ts), and every role runs `checkEnv(await discoverEnv(), role)` at start, so a role is asked only for what is declared for it. Migrations are found and applied by `@devresponse/voice-db`, not by the server.

### Q2. Which operator organization?

**Design.** 10.4: only the operator's organization may hold `voice.ops.*`. No variable name.

**Reading.** `VOICE_OPERATOR_ORG_ID`, the kit ID of DevResponse's organization, passed to `kitCallerFromClaims(claims, { operatorOrgId })`. Unset means null: no token may carry operator permissions, so a missing setting fails closed. It is not in `check-env.json`, so the checks run without operators.

### Q3. Which changes does the OpenAPI diff call breaking?

**Design.** 10.4: additive changes only within `/v1`; 10.8: a breaking change fails the build.

**Reading.** Removed operations, success responses or media types; a new required parameter, property or body; a narrower request type, a removed request enum value, a tighter limit or pattern; a removed or newly optional required response property, or a wider response type. New enum values in responses are allowed (clients treat them as open). Any change to a `oneOf` or `anyOf` is reported, the conservative reading. Before the merge bot first writes `apps/server/openapi.json` on main there is nothing to compare with, and the check passes with a note.

### Q4. May the kit be reached over plain HTTP?

**Design.** 10.9 and 12: the kit's tokens are verified against its JWKS, fetched from `KIT_URL`. Nothing says which protocol.

**Reading (integrator, 8 December 2026).** `https:` only, except `http:` on this computer (`localhost`, `127.0.0.1`, `[::1]`) for a kit run locally. Keys fetched in the clear could be swapped on the way, and a swapped key lets anyone mint tokens Voice accepts. The checks use `https://kit.invalid`, which nothing fetches at start. Since 9 December 2026 the variable is the API kit's, for the edge and the runner, with the same rule (packages/api-kit QUESTIONS.md Q14).

### Q5. How do a route and a job reach the database and other packages' services?

**Design.** AGENTS.md rule 3: other domains and every vendor only through their interfaces, and the composition root wires the real implementations (`workspace-layout.json`, kind `domain`; 20.3.4). Rule 4: `routes.ts` exports an `OpenAPIHono`, and `jobs.ts` job definitions, both discovered. Nothing said how a module-level router's handlers, or a job's run, get the database, the adapter lookup, the jobs handle or another package's service.

**Reading (integrator, 9 December 2026).** The server builds one `Services` per process (`@devresponse/voice-api-kit` `src/services.ts`): `db`, `adapters`, `jobs`, `now`, `logger`, and `domains`, other packages' services by contracts interface. The edge passes it to `createApiApp({ services })`, which puts it on every `/v1` request, and handlers read it with `services(c)`; the runner passes it to `startJobs({ services })`, and runs read it with `jobServices(job)`. `domain(services, key)` returns one package's service and throws `ServiceNotWiredError` while the server hasn't wired it, so a route that needs a package not merged yet answers a logged 500 rather than a wrong answer. No package opens a pool, a lookup or a jobs handle of its own, so each process keeps one of each. Routes stay module-level routers (rule 4 unchanged). The API kit may now import `@devresponse/voice-jobs`, for the handle's type; the jobs library keeps `services` opaque, since it sits below the API kit.

### Q6. Which services does the server wire, and how do the ones that need each other get built?

**Design.** 20.3.4: the integrator wires each package's implementation once it merges. AGENTS.md "Services": one set per process, built by the server.

**Reading (integrator, 9 December 2026).** `src/compose.ts` builds the set for the edge and the runner from each merged package's factory (each package's README, "Wiring"), and the parser gets none. Three services need each other: the adapters and W1-FAIL take a credential resolver that forwards to W1-CRED's once it is built, W1-CRED's job sender forwards to `services.jobs`, and `start()` puts the started jobs there; nothing calls them earlier. The tool dispatcher takes each tool's service from `services.domains` when the tool runs, because `toolHandlers` reads them when the dispatcher is built. Not wired, because its package hasn't merged: `dialer` (W2-DIAL); work that needs it answers `ServiceNotWiredError`, a logged 500. `consent` (W2-CONS) and `tasks` (W2-TASK) are wired since they merged (#151, #153); `tasks` asks a mayCall stand-in that answers `outbound_disabled`, so every callback is held for the staff, until W2-DIAL wires its own (briefs QUESTIONS.md Q38). Also not wired yet: W1-FAIL's switch effects (7.3: the trunk's origination order, the outbound routes, the re-embed), so an operator who switches a dependency finishes those by hand (runbook), and the operator's pages, which are W1-OPS's; W1-FAIL logs every breaker opening and refused switch at warn or error. An organization's own carrier account whose breaker opens goes to W1-CRED's `carrierWaiting`. W2-RULES's number guard replaces the contracts' `referenceNumberGuard` for CallerVerification when it merges (modules/appointments/service QUESTIONS.md Q16).

### Q7. Which rows does `vendor_bindings` start with?

**Design.** 7.1, 7.2 and 7.4; briefs QUESTIONS.md Q8.

**Reading (integrator, 9 December 2026).** As briefs Q8 says: `migrations/20261209234000_server_vendor_bindings.sql` writes one row for each dependency whose live adapter this build codes (`voice.inbound`, `voice.outbound`, `carrier`, `carrier.numbers`, `email`, `llm.jobs`, `embeddings`, `search.index`, `storage`, `document.extraction`), each with 7.1's whole order, the live adapter `live` and the others `coded`, mode `auto` except `manual` for `carrier.numbers`. It never replaces a row that exists. The rows are written as `voice_platform`, since the table forces row-level security even for its owner. No fallback starts Ready: the operator makes each one Ready with W1-FAIL's prepare, once its keys are set. The memory note "email and LLM fallbacks ready from day one" is met by doing that before launch, not by the migration, because a Ready fallback with no keys would take every email or LLM job the moment the live one failed.

### Q8. What does the capacity check before an automatic switch count?

**Design.** 7.3: new work moves to the fallback "only if the current number of calls at once fits within the fallback's known limit with 20% headroom"; 13.2 gives the limits. W1-FAIL's `headroomCapacityCheck` leaves both numbers to the composition root.

**Reading (integrator, 9 December 2026).** Only the voice engines have a limit of calls at once that matters (`src/capacity.ts`): GPT-Live 50, the lowest of 13.2's tiers, since the service doesn't know the operator's; Ultravox none, on Pro; ElevenLabs 4, the lowest below Enterprise; an engine the table doesn't name counts as 0, so the switch never moves calls to it until its limit is written there. The calls at once are the calls of the dependency's direction that haven't ended, on every account, because a switch moves every organization's new work. Every other dependency's fallback fits. No voice fallback is coded in Wave 1, so the check first matters when Ultravox is made Ready (phase 3).


### Q9. Does a change to an operation that answers 501 break `/v1`?

**Design.** 10.4: additive changes only within `/v1`; 10.8: a breaking change fails the build. The catalog in `packages/api-kit/src/catalog/v1/` declares every operation of design 10.3 from Wave 0, and an operation answers 501 until the package that owns it implements it.

**Reading (integrator, 9 December 2026).** No. `openapi:check` compares only the operations a router implements (`buildApi`'s `implemented`, keyed as api-kit `routeKey`), and says how many it left out. An operation that has only ever answered 501 has served no client, so no client depends on its shape, and correcting it before it is built breaks nothing. The consent, do-not-call and call-task schemas were corrected this way before W2-CONS and W2-TASK build them (briefs QUESTIONS.md Q38 and after). Such corrections come in integrator pull requests, before the owner implements the operation; a pull request that changes an operation's schema and implements it at once is still checked, since the implemented set comes from the head, the conservative reading. Once an operation is implemented, every later change to it is checked as Q3 says. If Yuri overrules this, a correction to an unbuilt operation needs `/v2`, or new fields beside the old ones.

### Q10. Does the parser role start W1-OPS's telemetry and log tap?

**Design.** 13.4 (metrics and traces by OpenTelemetry); 7.7 (the parser holds no secret); docs/briefs QUESTIONS.md Q30 ("the parser role has no database and records no SLO metric, so it gets the OTLP export alone"); modules/ops/observability `QUESTIONS.md` Q2.

**Reading (integrator, 9 December 2026).** Not yet. The parser has no metric store, and observability Q2 reads that it exports nothing until Yuri decides whether it may, since the OTLP settings carry the monitoring provider's token. A tap there would count lines nobody reads, and telemetry would export by OTLP only if those settings leaked into its environment. So `main.ts` gives the log tap to the edge's and the runner's loggers alone and imports `@devresponse/voice-observability` only for them, and `compose.ts` starts the telemetry (both) and the evaluator (runner). If Yuri allows the parser an export, `main.ts` starts `startTelemetry({ role: 'parser', version, logger })` with no database, after the parser's variable list (modules/knowledge/parser's test) names the OTLP settings.

**Decided** (Yuri, 9 December 2026, item 15 of the open decisions after Wave 1): as read: the parser exports no metrics or traces.

### Q11. What happens to a call that reaches an organization's own OpenAI project while the vendor refuses its key?

**Design.** 7.5 "Per call": "If a call fails on the organization's key before it's accepted and is still ringing, the retry uses the default." 7.5 "On failure": the credential is marked `invalid`, and owners and the operator are alerted. 7.5 "Trunks": an organization's own OpenAI project needs its own trunk, because the project ID is in the SIP address. Moving an organization's numbers when it adds or removes its own OpenAI project is open (docs/briefs QUESTIONS.md Q13).

**What the build does (Check 1 on fakes, 9 December 2026).** Work that resolves its key at each request falls back as the design says: a knowledge search's embedding refused on the organization's key marks the key invalid at once, raises `credential.invalid`, queues a re-check, and the next request, the call's summary included, uses the operator's key. A call is different. A number bought once the organization has its own key goes on the organization's own trunk, whose origination is its project's SIP address, so the call arrives in that project. Accepting or rejecting it needs that project's key; the operator's key belongs to another project and can't take it. So a call that rings while the key is refused is neither accepted nor retried: after the carrier's timeout it goes to the trunk's disaster recovery URL, the safety net. Call setup records the refused answer as the account's health (`modules/calls/setup`, `recordHealth`) and reports it through `reportFailure`, which marks the key invalid at once (#168; modules/calls/setup QUESTIONS.md Q15).

**Reading.** The ways the design's retry can be built, for Yuri: point the organization's trunk at the operator's project while its key is invalid, and back once a re-check passes (`ensureTrunk`, as inbound failover reorders origination, 7.3); or list the operator's project after the organization's own on every organization trunk, so a call its project can't take rings there next, after the carrier's timeout; or send such calls to the safety net and change the design's sentence.

**Decided** (Yuri, 9 December 2026): the first way. While an organization's own OpenAI key is refused, its numbers' trunks point at the operator's project, so their calls ring there and are taken with the operator's key; once a re-check passes, they point back. A call that rings before the switch still goes to the safety net. The design's 7.5 says so, and a keeper of the organization trunks does it: every minute it works out each organization trunk's origination with `credentialFor`, as `chooseTrunk` does when a number is bought (modules/core/org-api), and calls `ensureTrunk` when it changed, as the runner keeps the platform trunk (`src/platform-trunk.ts`).

### Q12. Who makes the operator's own trunk at a carrier, and how does its origination follow the `voice.inbound` binding?

**Design.** 7.3: "To make a fallback Ready, `drv ops prepare <dependency>` creates its accounts, vendor-side agents, voices, webhooks, trunks and termination credentials"; a voice engine's fallbacks are "extra origination addresses on the trunk, in order", switched to automatically "once Ready"; switching `voice.inbound` means "`ensureTrunk` reorders the trunk's origination addresses". 7.5 "Trunks"; 9.1. Numbers bought on the operator's accounts go on the operator's trunk at the carrier, the `trunks` row with `org_id` null and the default credential (docs/briefs/QUESTIONS.md Q13), and buying answers 503 until it exists. Briefs Q13 and contracts Q250 had `drv ops prepare carrier` make it, but `prepare` readies a fallback: W1-FAIL's refuses the live adapter, and the CLI is W5-CLI's. Nothing said who makes the live carrier's trunk on a new environment, so nothing did.

**Reading (integrator, 9 December 2026).** The runner keeps it, once the operator names it for the environment. Its job `server.platform_trunk` (`src/jobs.ts`) runs `keepPlatformTrunks` (`src/platform-trunk.ts`) every minute, and once more 10 seconds after a `voice.inbound` switch commits (W1-FAIL's switch effect, wired in `compose.ts`; by then every lookup has read the new binding). For each carrier that takes traffic (a live or Ready adapter of `carrier` or `carrier.numbers`) it keeps one trunk in the operator's default account (`env:<vendor>`), named by `VOICE_PLATFORM_TRUNK_NAME` (`src/env.ts`, such as `voice-staging`), and its row. Its origination lists the `voice.inbound` engines that take traffic, the live one first and then the Ready ones in the binding's order, each at its SIP address for the operator's own credential at that vendor. A Coded engine isn't listed, since a call sent there would find nothing prepared. An engine whose operator key isn't set is left off with an error log; with none left, nothing changes.

- Unset, the job does nothing, so the checks, the smoke test and a developer's computer never touch a carrier account. A name per environment means a runner pointed at another environment's account by mistake makes a trunk of its own beside the other's, instead of taking it over.
- The pass compares the wanted origination with the row, not the carrier, so a pass with nothing to change asks the carrier nothing. A trunk deleted at the carrier is made again by clearing its row's `origination` to `[]`; the row itself can't be deleted once numbers are on it (`phone_numbers.trunk_id`).
- It refuses to make a second operator trunk in an account that has one under another name, because buying a number takes the account's first one (org-api `chooseTrunk`): a trunk is renamed by hand, at the carrier and in its row (the runbook).
- It never sends the disaster recovery URL or termination, so it never undoes them: the URL is the safety net's (W1-SAFE, briefs Q24), whose map sync finds the new row and points the trunk at its Function within a minute or two; termination comes with the dialer (W2-DIAL).
- Organizations' own trunks are W1-API's (`chooseTrunk`, briefs Q13), which lists every coded engine. The two agree while GPT-Live is the only coded engine; when Ultravox is coded (phase 3), `chooseTrunk` should list only the engines that take traffic, as this job does, so that an operator without an Ultravox key can still sell numbers. What an organization trunk does while its key is refused is Q11.
- Each environment still needs its own carrier account (a Twilio subaccount will do): the safety net keeps one Function and one map per account, under fixed names (`modules/calls/safety-net`).

### Q13. How are staging and production kept apart while both use the one DevResponse Kit?

**Design.** 6.4: the kit owns people, organizations, roles and API keys, in its own database. 10.4 "Auth": Voice accepts kit tokens for the `devresponse-voice` audience. 10.9 "Kit changes": a token request names `resource=<voice>/v1`. 9.3: two environments, staging and production. 16: the Voice UI's sign-in test runs on staging. Nothing says whether staging has a kit of its own.

**What the build does (9 December 2026).** The kit has one deployment, on its production database. It mints a Voice token only for `resource=<VOICE_PUBLIC_ORIGIN>/v1`, one origin, and refuses any other resource with `invalid_target` (kit `src/lib/api-auth/resources.ts`). It allows one active platform client, which reads every organization's people (kit `src/lib/voice/platform-client.server.ts`). Every Voice token has the audience `devresponse-voice` (contracts `KIT_TOKEN_AUDIENCE`), and Voice checks the signature, the issuer (`KIT_URL`), the audience and the expiry (api-kit `src/kit-token.ts`), not the origin a token was minted for. So, with both environments on the one kit:

- the kit mints tokens for one environment at a time, and the Voice UI, which takes its tokens from the kit's session, works with that one only;
- each environment accepts the other's tokens, for their 15 minutes, with the same person, organization and permissions;
- both hold the one platform client's secret, so staging can read every real organization's people.

**Reading (integrator, 9 December 2026).** Staging first, as the kit's own guide has it: the kit's `VOICE_PUBLIC_ORIGIN` names staging, and staging holds the platform client and gets only test organizations (infra runbook, "One kit, then a kit for staging"). Before production takes calls beside staging, Yuri chooses one of these:

- **A kit for staging** (the integrator's recommendation): a second deployment of the kit with its own database, people and platform client, whose `VOICE_PUBLIC_ORIGIN` names staging, while production's names production. It needs no code change in either repository, and staging never holds a key to real people. It needs a domain outside the production kit's cookie domain, for the staging kit and the staging Voice UI, since the kit's session cookie goes to every host under that domain (kit `docs/configuration.md`, `COOKIE_DOMAIN`).
- **One kit naming both origins**: the kit mints for a list of Voice origins, each token names the origin it was minted for, Voice checks that against its own `VOICE_PUBLIC_ORIGIN`, and the kit allows a platform client per origin. This changes the token contract (10.4) in both repositories and the kit's rule of one platform client (its ADR-0003), and a kit merge deploys the kit's production. Staging would still read every real organization's people.

**Decided** (Yuri, 9 December 2026, item 21 of the open decisions after Wave 1): a kit for staging, before production takes calls: a second deployment of the kit with its own database, people and platform client, on a domain outside the production kit's cookie domain, whose `VOICE_PUBLIC_ORIGIN` names staging. Until it exists, staging uses the one kit with test organizations only (infra runbook, "One kit, then a kit for staging").
