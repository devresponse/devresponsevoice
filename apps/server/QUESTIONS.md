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

**Reading (integrator, 9 December 2026).** `src/compose.ts` builds the set for the edge and the runner from each merged package's factory (each package's README, "Wiring"), and the parser gets none. Three services need each other: the adapters and W1-FAIL take a credential resolver that forwards to W1-CRED's once it is built, W1-CRED's job sender forwards to `services.jobs`, and `start()` puts the started jobs there; nothing calls them earlier. The tool dispatcher takes each tool's service from `services.domains` when the tool runs, because `toolHandlers` reads them when the dispatcher is built. Not wired, because its package hasn't merged: `dialer` (W2-DIAL); work that needs it answers `ServiceNotWiredError`, a logged 500. `consent` (W2-CONS) and `tasks` (W2-TASK) are wired since they merged (#151, #153); `tasks` asks a mayCall stand-in that answers `outbound_disabled`, so every callback is held for the staff, until W2-DIAL wires its own (briefs QUESTIONS.md Q38). Also not wired yet: W1-FAIL's switch effects (7.3: the trunk's origination order, the outbound routes, the re-embed), so an operator who switches a dependency finishes those by hand (runbook), and the operator's pages, which are W1-OPS's; W1-FAIL logs every breaker opening and refused switch at warn or error. An organization's own carrier account whose breaker opens goes to W1-CRED's `carrierWaiting`. W2-RULES's number guard replaces the contracts' `referenceNumberGuard` for CallerVerification when it merges (packages/appointments QUESTIONS.md Q16).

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

**Design.** 13.4 (metrics and traces by OpenTelemetry); 7.7 (the parser holds no secret); docs/briefs QUESTIONS.md Q30 ("the parser role has no database and records no SLO metric, so it gets the OTLP export alone"); packages/observability `QUESTIONS.md` Q2.

**Reading (integrator, 9 December 2026).** Not yet. The parser has no metric store, and observability Q2 reads that it exports nothing until Yuri decides whether it may, since the OTLP settings carry the monitoring provider's token. A tap there would count lines nobody reads, and telemetry would export by OTLP only if those settings leaked into its environment. So `main.ts` gives the log tap to the edge's and the runner's loggers alone and imports `@devresponse/voice-observability` only for them, and `compose.ts` starts the telemetry (both) and the evaluator (runner). If Yuri allows the parser an export, `main.ts` starts `startTelemetry({ role: 'parser', version, logger })` with no database, after the parser's variable list (packages/parser's test) names the OTLP settings.

### Q11. What happens to a call that reaches an organization's own OpenAI project while the vendor refuses its key? (open, for Yuri)

**Design.** 7.5 "Per call": "If a call fails on the organization's key before it's accepted and is still ringing, the retry uses the default." 7.5 "On failure": the credential is marked `invalid`, and owners and the operator are alerted. 7.5 "Trunks": an organization's own OpenAI project needs its own trunk, because the project ID is in the SIP address. Moving an organization's numbers when it adds or removes its own OpenAI project is open (docs/briefs QUESTIONS.md Q13).

**What the build does (Check 1 on fakes, 9 December 2026).** Work that resolves its key at each request falls back as the design says: a knowledge search's embedding refused on the organization's key marks the key invalid at once, raises `credential.invalid`, queues a re-check, and the next request, the call's summary included, uses the operator's key. A call is different. A number bought once the organization has its own key goes on the organization's own trunk, whose origination is its project's SIP address, so the call arrives in that project. Accepting or rejecting it needs that project's key; the operator's key belongs to another project and can't take it. So a call that rings while the key is refused is neither accepted nor retried: after the carrier's timeout it goes to the trunk's disaster recovery URL, the safety net. And call setup records the refused answer as the account's health only (`packages/calls/setup`, `recordHealth`), so the call doesn't mark the key invalid: other work, or the daily re-check, does.

**Reading.** Open. The ways the design's retry can be built are for Yuri: point the organization's trunk at the operator's project while its key is invalid, and back once a re-check passes (`ensureTrunk`, as inbound failover reorders origination, 7.3); or list the operator's project after the organization's own on every organization trunk, so a call its project can't take rings there next, after the carrier's timeout; or send such calls to the safety net and change the design's sentence. Meanwhile call setup should report a refused answer on an organization's key through `reportFailure`, as 7.5 "On failure" says, which needs no decision (W1-SETUP).
