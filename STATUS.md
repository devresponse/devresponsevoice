# Status board

Owned by the integrator (design 20.8). One row per work package. States: not started, building, in review, merged, blocked.

Last updated Dec 9, 2026, 13:34 UTC: every Wave 1 package of this repository is merged but W1-OPS, which is finishing: its telemetry with Voice's own metric store and `GET /v1/ops/slos` (#143), the dead man's switch evaluator with pages by email (#144), the probe calls, API checks and `GET /v1/ops/probes` (#145), and the burn-rate, safety-net and breaker pages (#146) are merged, and the server starts them (telemetry and the log tap in the edge and the runner, the evaluator in the runner); so are the daily digest (#148), the runbook index (#149) and its notes on what the server wires (#154) (`docs/briefs/W1-OPS.md`; readings in `docs/briefs/QUESTIONS.md` Q30 to Q37). The briefs for W2-CONS and the held-callback half of W2-TASK, which start with Wave 1 for the pilot, are merged (#147), and so are W2-CONS's consent service and tables (#151) and W2-TASK's call tasks (#153), both wired into the server, with their routes (#155, #156) and the nightly do-not-call purge (#157), whose alert on a key no longer configured pages the on-call (#162) (`docs/briefs/W2-CONS.md`, `docs/briefs/W2-TASK.md`; readings in `docs/briefs/QUESTIONS.md` Q38 to Q43), with the consent, do-not-call and call-task schemas of `/v1` corrected before anyone builds them (Q40; `apps/server/QUESTIONS.md` Q9). Check 1 has started on fakes: an inbound call that books an appointment, an organization out of minutes, a held callback with "stop calling me", a runner killed mid-call whose call another copy takes over, and a deploy whose draining copy keeps its call pass through the edge and the runner as the server composes them (below). Merged: W1-FAIL, W1-CRED with its termination store and monthly rotation, W1-INFRA with its image promotion, backups switch and full-database runbook (#160, #163), W1-SUPA, W1-SUPB with its shared packages, W1-UPL, W1-TW with its probe calls, W1-OA, W1-EVT, W1-LIM with its roll-over job, W1-API with every route, W1-PARSE with its hidden-text, web-link and well-formed XML follow-ups (#158), W1-APPT with the voicemail's message and staff email (#115), the fourth batch (W1-SETUP, W1-RUN and W1-TOOLS), W1-KNOW with search, verified deletion, the drift checks, re-embedding and the search index outbox, W1-SAFE with the safety net's Function, map sync, voicemail import and purge, and W1-KIT, whose kit pull requests merged on Yuri's word, because a kit merge deploys production. W1-UI's pull requests (#36 to #44 in `devresponse/devresponseapps`) are in review; a merge to that repository's `main` redeploys the demo apps, so it waits on Yuri. What W1-OPS builds on is merged: the SLO metrics and the dead man's switches in the contracts, with core's metric helpers and the switch table (#128; contracts `QUESTIONS.md` Q269); each package recording its metric and reporting its switch (#129 to #134, #136); and probe calls through the carrier (#137, contracts Q270; the Twilio side in #139). Main's tests on Node 24 run test files in parallel on one database, so a test that expects the events stream to replay waits for the stream's horizon (#135). The server runs what is merged (#111): the edge and the runner each build one set of services at start (`apps/server/src/compose.ts`), the runner works the jobs and follows calls, the parser role serves its private endpoints, and the first `vendor_bindings` rows name each dependency's live adapter (`apps/server/QUESTIONS.md` Q6 to Q8); knowledge search and the re-embed after an embeddings switch are wired (#117, #127). Consent and call tasks are wired, with a mayCall stand-in that answers `outbound_disabled`, so every callback is held for the staff (`docs/briefs/QUESTIONS.md` Q38); the dialer is wired when W2-DIAL merges. On 9 December Yuri added routes for staff, availability rules and contacts' PINs (design 10.4; `docs/briefs/QUESTIONS.md` Q17) and allowed web links in Word files (design 7.7; `packages/parser/QUESTIONS.md` Q8). A database connection that drops while idle is logged instead of stopping the process (#161). A job can now be sent in the caller's transaction, so it exists only if the transaction commits (#74, `packages/jobs` README). Yuri decided two questions on 9 December: production runs the exact image staging tested, which CI publishes to GitHub's registry after each checked `main` build (#59, #61; `infra/QUESTIONS.md` Q3), and the events stream may send IDs out of numeric order, with clients dropping repeated IDs (#60; design 10.9). Yuri also approved two changes to the build plan: W1-LIM's job that opens each organization's next allowance cycle, and the shared adapter packages `s3-api` and `embed-http` (design 20.5, 14.8). Routes and jobs reach the database and each other through `services(c)` and `jobServices(job)` (#31, `packages/api-kit` README), with LISTEN through `notifications` (#38). Wave 0 is merged (F1 to F5) and Check 0 passed (below). The 62 defects of the review of 5 December 2026 are fixed and merged, and Yuri's decisions of 8 December are merged on their own branches (below). Work package cards, with what each one reads, owns and builds, are in design section 20.5.

## Review of 5 December 2026

| Branch | Owner | State | Open approvals |
| --- | --- | --- | --- |
| `wp/review-fixes` | Integrator | Merged (#6): all 62 defects are fixed in the files | Defects 3, 55, 38, 41, 32, 31, 45, 26 and 58 each have a part that waits for Yuri: a change to the design, or a repository setting. The branch does not edit `docs/design/` and changes no setting. For review items 52, 53, 47 and 22, which Yuri had not answered then, the branch applies a reading, recorded in the `QUESTIONS.md` of the package it touches; Yuri decided all four on 8 December 2026 (#14) |
| `wp/integrator-ownership-notice` | Integrator | Merged (#7): item 6, all rights reserved, with third-party notices and `"license": "UNLICENSED"` in every package | |
| `wp/integrator-security-checks` | Integrator | Merged (#8): item 4, the security checks (`.github/workflows/security.yml`), the 24-hour hold and `SECURITY.md`; both images now take Debian's updates, and the Node image has no npm | Yuri turns on secret scanning with push protection, private vulnerability reporting and Dependabot alerts (`toolchain/ci/README.md`, "Repository settings the workflows rely on") |
| `wp/integrator-protect-main` | Integrator | Merged (#9): item 3, the rule on `main` (`toolchain/ci/github/main-ruleset.json`) and the merge bot's GitHub App | Yuri creates the app, adds its ID and key to the repository, then imports the rule with the app as its only bypass (`toolchain/ci/README.md`, "Protecting main"). That also settles defect 26 |
| `wp/design-review-items-16-20-26` | Integrator | Merged (#11): items 16, 20 and 26 in the design. Production deploys only by a person's promotion from staging (9.3, W1-INFRA, `AGENTS.md`); W2-CONS and the held-callback half of W2-TASK start with Wave 1 (17, 20.5 to 20.7); `bookAppointment` takes `phone?` when the caller's number is withheld (10.3) | |
| `wp/integrator-booking-decisions` | Integrator | Merged (#12): items 26 and 27 in the contracts. A withheld caller books under the number they give; on an approval-only service a cancellation or a confirmation takes effect at once (`packages/contracts/QUESTIONS.md` Q135, Q143) | |
| `wp/design-review-needed-now` | Integrator | Merged (#14): items 21, 22, 42, 45, 47, 52, 53, 54, 63, 64 and 65 in the design (both copies) and the contracts, and the agent rules of items 5 and 7 (`AGENTS.md`). Staff get a short email with a link; a fixed notice comes before every greeting; do-not-call entries are kept 1 year; staff acting for a customer only stop or restrict outbound calling and only read webhooks; a call lasts at most 30 minutes unless its plan sets another; operator keys go only to super admins and people they name; impersonated kit sessions get no Voice token; a tenth permission, `voice.calls.manage`; three failed probes in a row open the platform's breaker; an organization's own Twilio account never falls back, and a text always goes through the carrier that holds its number. The kit token spec is version 3 | Item 5: Yuri sets GitHub to require approval before checks run for outside contributors. Item 7: Yuri creates the protected GitHub environment before any real test key goes into GitHub. Item 104: Yuri approves the French notice with the other fixed texts |

## Human track

| ID | What | Who | State |
| --- | --- | --- | --- |
| H1 | Accounts and credentials (checklist below) | Yuri | Not started |
| H2 | Prices and the grace period (design 14.10), before Wave 4 | Yuri | Open |
| P0-2 | Phase 0 calls with real accounts; the recordings are then folded into the fakes | Yuri runs them; an agent folds them in | Not started |

H1 checklist (design 20.5):

- [ ] An isolated OpenAI project for testing
- [ ] A Twilio trunk and test numbers
- [ ] Amazon SES and Postmark
- [ ] Anthropic
- [ ] Cloudflare R2 and Amazon S3
- [ ] An AWS KMS key with imported key material
- [ ] Railway projects
- [ ] A paging tool and a status page
- [ ] Before Wave 3: Ultravox, ElevenLabs, Telnyx and turbopuffer
- [ ] During Wave 2: applications to Polar, Stripe and Paddle

## Wave 0: Foundation

F1 goes first, alone. Then F2, F3 and F4 run in parallel, and F5 follows. P0-1 can run alongside.

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| F1 | Repository and toolchain | Claude | `wp/f1-toolchain` | Merged (#1) | |
| F2 | Core and database | Claude, in its own project thread | `wp/f2-core-db` | Merged (#17) | The integrator reviewed the schema spec (card, 20.5) and asked for four changes, made before the merge: a pooled connection outside `withOrg` and `withPlatform` is refused, deleting a call takes its legs, turns, state and commands and keeps its usage, and an organization may change only its own settings in `orgs` and never delete a deletion record |
| F3 | Contracts | Claude | `wp/f3-contracts`, `wp/f3-vendor-fakes`, `wp/f3-domain-fakes` | Merged (#2, #3, #4) | Open items, several for Yuri, are listed at the end of `packages/contracts/QUESTIONS.md` |
| F4 | API skeleton | Claude, in its own project thread | `wp/f4-api-skeleton` | Merged (#18) | Built on F2's modules before the merge, as its brief asked: `defineEnv` and `checkEnv` per role, the package list, the migration runner, the logger, and core's `errors.ts` as the API's one problem shape. Yuri added `GET /v1/numbers`, the list of the organization's numbers, on 8 December (#22; `packages/api-kit/QUESTIONS.md` Q10). After the merge the integrator owns `apps/server` (design 20.3.4) and wires the runner role to F5 (F5's row) |
| F5 | Jobs and adapter lookup | Claude, in its own project thread | `wp/f5-jobs` | Merged (#23) | pg-boss runs as its own role, `voice_jobs`, which owns the `pgboss` schema and holds nothing on Voice's tables, and the service's roles hold nothing on `pgboss`; tests check both on Bun and Node. The integrator accepted its readings, `packages/jobs/QUESTIONS.md` Q1 to Q8, and asked for four changes before the merge: those two isolation tests, a scheduler pass short enough for a fast cron test, a platform-wide schedule in the README, and `job.send`, so a job's run can send other jobs. Since #111 the edge and the runner start the jobs and the adapter lookup, and only the runner works jobs, with W1-EVT's event sink for `job.dead`. Both need the migrations applied before they start, which W1-INFRA's deploy does, and so do CI's start checks (#111) |
| P0-1 | Phase 0 scripts | Integrator | `wp/p0-1-phase0-scripts` | In progress: the recorder and the OpenAI and Twilio checks are in; the rows that need other accounts follow | |

Integrator guards (#19): CI refuses a pull request whose new migration sorts before or with the latest on `main`, or that changes or removes one on `main` (AGENTS.md rule 5), and a file's top-level `beforeAll` hooks run in order on Node as on Bun.

## Wave 1: Inbound (release 1)

All start together once Wave 0 is merged. W2-CONS and the held-callback half of W2-TASK (Wave 2 table) start with them, for the pilot (review item 20; design 20.5).

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W1-OA | GPT-Live engine adapter | Builder thread "Build GPT-Live engine adapter" | `wp/w1-oa-gptlive` | Merged (#49) | For the runner (W1-RUN): GPT-Live can't be given the plan's call limit, so the runner hangs up at it (`packages/adapters/engine-gptlive/QUESTIONS.md` Q12). Phase 0 settles the clip event (Q4) and whether a recording needs `store: true` (Q10) |
| W1-TW | Twilio carrier adapter | Builder thread "Build Twilio carrier adapter" | `wp/w1-tw-twilio`, `wp/w1-tw-probe-calls` | Merged (#48, #139) | Termination answers `sips:<trunk domain>:5061` (contracts Q251, #52). Trust Hub registration waits for W2-CID (`packages/adapters/carrier-twilio/QUESTIONS.md` Q9). Places W1-OPS's probe calls with inline TwiML; English lines say `en-CA` in the voice the account maps to it, which phase 0 confirms (Q14) |
| W1-SUPA | Email and LLM adapters | Builder thread "Build email and LLM adapters" | `wp/w1-supa-adapters` | Merged (#47) | Default models `gpt-6-luna` and `claude-haiku-5-5`, set by `OPENAI_TEXT_MODEL` and `ANTHROPIC_TEXT_MODEL` |
| W1-SUPB | Embeddings and storage adapters | Builder thread "Build storage and embedding adapters" | `wp/w1-supb-adapters`, then `wp/w1-supb-shared-packages` | Merged (#30, #41, #73) | Yuri approved the shared packages `s3-api` and `embed-http` on 9 December (design 20.5): the stores and embedders import them since #73 |
| W1-FAIL | Failover mechanism | Builder thread "Build vendor failover" | `wp/w1-fail-failover` | Merged (#27, #51) | The integrator wrote the first `vendor_bindings` rows (#111; `docs/briefs/QUESTIONS.md` Q8, `apps/server/QUESTIONS.md` Q7). The server wires `createFailoverServices` with the capacity check, which counts each voice engine's open calls, and the owners-told hand-off to W1-CRED (#111; `packages/failover/QUESTIONS.md` Q2, Q3; `apps/server/QUESTIONS.md` Q8) |
| W1-CRED | Organization credentials | Builder thread "Build organization credentials" | `wp/w1-cred-credentials`, then `wp/w1-cred-rotation` | Merged (#28, #42, #44, #53) | Owns the trunk termination password and its monthly rotation (`docs/briefs/QUESTIONS.md` Q7; contracts Q244, Q249, Q250). Listens through `services(c).notifications` (#38) |
| W1-EVT | Events and webhooks | Builder thread "Build events and webhooks" | `wp/w1-evt-webhooks` | Merged (#32, which replaced #29; #129) | Records the events stream's lag (#129). Its event sink is what the runner role hands F5's `startJobs` for `job.dead` (F5's row). Builds the `/v1/webhooks` routes too (`docs/briefs/QUESTIONS.md` Q6). Stream IDs may arrive out of numeric order, and clients drop repeated IDs (Yuri, 9 December; #60, design 10.9 "Reconnect"); W1-UI's brief carries the client's side |
| W1-UPL | Uploads | Builder thread "Build uploads" | `wp/w1-upl-uploads` | Merged (#46) | |
| W1-KNOW | Facts and knowledge | Builder thread "Build facts and knowledge" | `wp/w1-know-facts`, `wp/w1-know-search-postgres`, `wp/w1-know-documents`, `wp/w1-know-purge-prices`, `wp/w1-know-search`, `wp/w1-know-deletion`, `wp/w1-know-drift`, `wp/w1-know-reembed`, `wp/w1-know-outbox`, `wp/w1-know-deleted-orgs` | Merged (#79, #80, #86, #92, #116, #118, #120, #126, #136, #138) | Builds the operator's search index routes (`docs/briefs/QUESTIONS.md` Q15). Its `knowledgePurge` is what W1-API's organization purge calls to drop its index spaces (Q14; #84, #92). The server builds its service with the adapter lookup and failover, which search reads (#117; `packages/knowledge/QUESTIONS.md` Q20, Q22), and wires its embeddings switch effect, the re-embed into a new index generation (#127; Q33). Reports the search outbox's, the queued documents' and the storage reconciler's dead man's switches (#136). Leaves organizations the kit deleted out of the re-embed and the index sync (Q37, Q42). Marking an external search index Ready is a hand edit until phase 3 (Q39); the integrator adds its new tables to `SCHEMA.md` |
| W1-PARSE | Parser service | Builder thread "Build parser service" | `wp/w1-parse-extractor`, `wp/w1-parse-greetings`, `wp/w1-parse-docx-hidden`, `wp/w1-parse-style-case`, `wp/w1-parse-deep-nesting` | Merged (#88, #90, #96, #98, #158) | Its private endpoints stay out of `/v1/openapi.json` (`docs/briefs/QUESTIONS.md` Q16). Word text hidden through any style level is dropped, and web links are the only outside relationship a Word file may have (Yuri, 9 December; `packages/parser/QUESTIONS.md` Q8, Q22). A Word part that is not well-formed XML, or nests deeper than the limit, is refused before mammoth reads it (#158; Q23). The parser role and the local extractor run in the server since #111 |
| W1-APPT | Appointments, messages, verification | Builder thread "Build appointments and messages" | `wp/w1-appt-appointments`, `wp/w1-appt-routes`, `wp/w1-appt-messages`, `wp/w1-appt-verification`, `wp/w1-appt-emails`, `wp/w1-appt-followups` | Merged (#81, #83, #85, #89, #91, #94, #97, #99, #114) | Serves `/v1/messages` as well, since it owns `messages` (`docs/briefs/QUESTIONS.md` Q9), and the routes for staff, availability rules and PINs that Yuri added (Q17; #97). The integrator built `recordVoicemail` and the voicemail's staff email with their contract (#115; contracts `QUESTIONS.md` Q266; `packages/appointments/QUESTIONS.md` Q19), which W1-SAFE's import calls |
| W1-SETUP | Call setup and call token | Builder thread "Build call setup" | `wp/w1-setup-engine`, `wp/w1-setup-carriers`, `wp/w1-setup-bench` | Merged (#105, #108, #109, #113) | Every webhook of 10.1, the engines' and the carriers', with one handler per interface (`docs/briefs/QUESTIONS.md` Q18). Hours never refuse a call (Q19); which refused calls leave a row (Q20); the row is written before the answer (Q21). Local call setup answers in about 13 ms at p95 (#109). Its change requests, the opening-hours helper, an outbound opening helper and the status URL's `number` parameter, are in the contracts (#112; `packages/calls/setup/QUESTIONS.md` Q4, Q8, Q11), and call setup uses them since #113 |
| W1-RUN | Call runner | Builder thread "Build call runner" | `wp/w1-run-handoff-commands`, `wp/w1-run-runner`, `wp/w1-run-review-fixes` | Merged (#102, #107, #110) | Implements `CallHandoff`, with the engines' webhook events in its table `call_engine_events` (contracts `QUESTIONS.md` Q258, Q260; in the schema spec since #111), and `CallCommands`, with the contract's statuses in `call_commands` (`docs/briefs/QUESTIONS.md` Q22). Counts every call it followed (contracts Q261). The runner role starts it, and drains it on SIGTERM (#111) |
| W1-TOOLS | Tool server | Builder thread "Build tool server" | `wp/w1-tools-dispatcher`, `wp/w1-tools-http`, `wp/w1-tools-mcp` | Merged (#101, #104, #106) | Checks on every request that the token's call hasn't ended (contracts `QUESTIONS.md` Q259). Its dispatcher is `toolDispatcher` in `DomainServices`, which the runner calls for client delegation. The server looks each tool's service up when a tool is called, so consent and call tasks answer now that W2-CONS and W2-TASK are wired |
| W1-API | Organization and operator API | Builder thread "Build organization API" | `wp/w1-api-people`, `wp/w1-api-orgs`, `wp/w1-api-agents`, `wp/w1-api-numbers`, `wp/w1-api-calls`, `wp/w1-api-ops` | Merged (#64, #65, #69, #71, #72, #75): every route | Implements `PeopleDirectory`, the people lookup W1-CRED, W1-LIM and W1-APPT use (contracts `QUESTIONS.md` Q243), and the audit log's writer for the hook of #62 (`packages/api-kit/QUESTIONS.md` Q6). Writes both suspension columns, which W1-LIM's `effect()` reads (contracts Q255). Next: a follow-up that queues its jobs in the caller's transaction (#74) and sends its vendor work through failover. Its organization purge comes after W1-KNOW's first pull request (`docs/briefs/QUESTIONS.md` Q14) |
| W1-LIM | Managed plans and limits | Builder thread "Build managed plans and limits" | `wp/w1-lim-limits`, then `wp/w1-lim-roll-cycles` | Merged (#66, #68) | Yuri approved its job that opens each organization's next cycle on 9 December (design 20.5 and 14.8; contracts Q236). Its tables beyond the spec are in `packages/db/SCHEMA.md` since #103 (`packages/billing-limits/QUESTIONS.md` Q1) |
| W1-SAFE | Safety net | Builder thread "Build safety net" | `wp/w1-safe-function`, `wp/w1-safe-map`, `wp/w1-safe-import`, `wp/w1-safe-metrics` | Merged (#122, #124, #125, #131) | Counts the calls it took and reports the map's dead man's switch (#131). One protected Twilio Function, with its own Sync map and list, in each Twilio account that holds Voice's trunks; voicemails become messages through `recordVoicemail` (`docs/briefs/QUESTIONS.md` Q24 to Q27). Nothing makes the operator's own trunk row yet (`drv ops prepare carrier` has no carrier step): the integrator's, before Check 1 on staging (Check 1 on fakes makes the row itself) |
| W1-OPS | Observability and probes | Builder thread "Build observability and probes" | `wp/w1-ops-telemetry`, `wp/w1-ops-switches`, `wp/w1-ops-probes`, `wp/w1-ops-burn`, `wp/w1-ops-digest`, `wp/w1-ops-runbooks` | Merged: #143 to #146, #148, #149, #154 and #162, wired into `apps/server` (#150) | What it builds on is merged (#128 to #134, #136, #137, #139). Voice keeps its own store of the SLO metrics, with OTLP export as configuration (`docs/briefs/QUESTIONS.md` Q30); pages and the digest go by email until Yuri picks the paging tool (H1; Q31); probe calls ring a test organization from a test number (Q32, Q33) and count in the SLOs until Yuri decides otherwise (Q35). The server wires its telemetry and log tap in the edge and the runner, and the evaluator in the runner; the parser gets neither until Yuri decides its export (`apps/server/QUESTIONS.md` Q10) |
| W1-INFRA | Infrastructure | Builder thread "Build Railway infrastructure" | `wp/w1-infra-railway`, then `wp/w1-infra-review-1`, `wp/w1-infra-image-promotion` and `wp/w1-infra-database-full` | Merged (#34, #37, #59, #134, #160) | Reports the backups' dead man's switch from the Postgres image (#134). Its runbook says what to do when the database is full (13.4; #160, in the index since #163). Each deploy applies the migrations (`packages/db`) before the roles start (F5's row). Staging follows `main-bun` from GitHub's registry, and production runs a digest a person promotes (Yuri, 9 December; `infra/QUESTIONS.md` Q3; CI's publish job, #61). Yuri decides Q4 to Q6 (the backup key, the DNS zone, the runner's drain). The deletion log's format is in the contracts (#36, Q245); W1-KNOW and W1-API sweep `running` deletions when they start (Q2) |
| W1-KIT | Kit changes, in `devresponse/devresponsekit` | Builder thread "Build Voice kit changes" | `feat/voice-<slug>` in the kit | Merged in the kit (#541, #542, #543, after the security fixes of #544; kit `main` at `254f42b`) | A merge to the kit's `main` deploys the kit to production, so each kit pull request merged only when Yuri said so. Before the Voice UI's staging sign-in test, Yuri does the kit's steps for Voice (kit `docs/configuration.md`, "Connecting Voice, step by step") |
| W1-UI | Voice UI shell and first screens, in `devresponse/devresponseapps` | Builder thread "Build Voice UI shell and first screens" | `feat/voice-ui-<slug>` there | In review: `devresponseapps` #36 to #44, stacked | A merge to that repository's `main` redeploys the three demo apps on the kit's production database, so merging waits on Yuri's word. `app-voice` from `app-shared`, synced to the kit's `254f42b`; the API client vendored and pinned by its hashes (`docs/briefs/QUESTIONS.md` Q28); the token kept only in memory (Q29). Its end-to-end sign-in test runs once staging exists (H1) |

## Wave 2: Outbound (release 2)

W2-RULES can start any time after Wave 0.

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W2-RULES | Rules engine | | | Not started | |
| W2-CONS | Consent and do-not-call | Builder thread "Build consent and do-not-call" | `wp/w2-cons-service`, `wp/w2-cons-routes`, `wp/w2-cons-purge` | Merged (#151, #155, #157): the service and tables, wired into `apps/server`, the routes and the nightly purge of expired entries. W1-OPS pages on the purge's unknown-key line (#162) | Starts with Wave 1 (review item 20). Its keys are `DO_NOT_CALL_HMAC_KEYS`, which staging and production need before they run a build with it (`docs/briefs/QUESTIONS.md` Q39) |
| W2-TASK | Call tasks | Builder thread "Build call tasks and held callbacks" | `wp/w2-task-service`, `wp/w2-task-routes` | Merged (#153, #156): the `TaskService` and `call_tasks`, wired into `apps/server`, and the `/v1/call-tasks` routes | Held callbacks start with Wave 1 (review item 20): the whole `TaskService` and the `/v1/call-tasks` routes now, booking reminders with the dialer in Wave 2 (`docs/briefs/QUESTIONS.md` Q38). The server wires `tasks` with a mayCall stand-in that answers `outbound_disabled`, so every callback is held for the staff |
| W2-DIAL | Dialer and routes | | | Not started | |
| W2-VM | Opening and voicemail | | | Not started | |
| W2-CID | Caller ID and reputation | | | Not started | |
| W2-UI | Outbound screens, in `devresponse/devresponseapps` | | | Not started | |

## Wave 3: Fallbacks (release 3)

The adapters W3-UV, W3-EL, W3-TX, W3-TPUF and W3-KOSHA can start any time after Wave 0. They are switched on only in release 3.

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W3-UV | Ultravox adapter and routes | | | Not started | |
| W3-EL | ElevenLabs adapter (Coded) | | | Not started | |
| W3-TPUF | turbopuffer search adapter | | | Not started | |
| W3-KOSHA | Kosha search adapter (Coded) | | | Not started | |
| W3-TX | Telnyx carrier | | | Not started | |
| W3-AWS | AWS fallback host | | | Not started | |
| W3-DRILL | Drills | | | Not started | |

## Wave 4: Billing (release 4)

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W4-CAT | Catalog | | | Not started | Prices wait for H2 |
| W4-RATE | Rating and ledger | | | Not started | |
| W4-POLAR | Polar adapter | | | Not started | |
| W4-STRIPE | Stripe adapter (Coded) | | | Not started | |
| W4-PADDLE | Paddle adapter (Coded) | | | Not started | |
| W4-BAPI | Billing API and states | | | Not started | |
| W4-UI | Plan and billing screens, in `devresponse/devresponseapps` | | | Not started | |

## Wave 5: API, screens and campaigns (release 5)

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W5-CAMP | Campaigns | | | Not started | |
| W5-CLI | `drv` CLI | | | Not started | |
| W5-UI | Remaining screens, in `devresponse/devresponseapps` | | | Not started | |
| W5-API | Remaining endpoints | | | Not started | |

## Wave 6: Hardening

| ID | Package | Owner | Branch | State | Blockers and change requests |
| --- | --- | --- | --- | --- | --- |
| W6-LOAD | Load | | | Not started | |
| W6-FAIL | Failure drills | | | Not started | |
| W6-SEC | Security review | | | Not started | |

## Integration checks (design 20.7)

The next wave starts only when the previous check passes.

| Check | Covers | State |
| --- | --- | --- |
| Check 0 | Wave 0: both runtimes, the OpenAPI document, the generated client | Passed on Dec 8, 2026, on `main` at `618409a` (evidence below) |
| Check 1 | Inbound end to end, then the pilot | Started on Dec 9, 2026: on fakes, the call, out of minutes, the held callback, the takeover and the drained deploy pass; the rest is listed below |
| Check 2 | Outbound | Not run |
| Check 3 | Fallbacks | Not run |
| Check 4 | Billing | Not run |
| Check 5 | Campaigns, CLI, every endpoint | Not run |

### Check 0 evidence

Design 20.7: "Both roles start on Bun and Node; `/v1/openapi.json` complete; the generated client builds in the UI repository". Run by the integrator on Dec 8, 2026.

- **The roles start.** `bun run smoke` starts the edge, the runner and the parser on Bun 1.4.4 and on Node 24.23.0, and each answers `/healthz` (CI's "Tests and roles" jobs run it on every pull request and on `main`). None of them starts jobs yet (F5's row).
- **The document is complete.** `apps/server/test/routes.test.ts` checks on every pull request that `/v1/openapi.json` declares every route of the catalog and every endpoint that design 10.4 and 14.6 name. On `main` the document has 141 operations. A separate count from the design's text agrees: the 103 endpoints the two sections write out are all there, and the other 38 are what their rows give in words (CRUD for contacts, appointments, webhooks and the facts, the list of messages, archive and delete for calls, the webhook delivery log and replay, and the document itself). The edge serves it to any valid kit token, like `GET /v1/me` (`packages/api-kit/src/catalog/v1/me.ts`).
- **The client builds in the UI repository.** `@devresponse/voice-api-client` from `main` (`eb08bca`, which already had `GET /v1/numbers`), added as a workspace package to a scratch copy of `devresponse/devresponseapps` at `6580f47`, with a Next.js page that lists numbers in the browser and buys one on the server. It typechecks with `app-shared`'s `tsconfig.json` and TypeScript 5.9.3, and `next build` (Next.js 16.3.8, Turbopack, Node 24) builds it with no `transpilePackages`. A wrong field (`data.itemz`) or a wrong parameter type (`limit: "50"`) fails the typecheck. Nothing was committed to `devresponseapps`: W1-UI's brief decides how `app-voice` gets the package.

### Check 1 evidence

Design 20.7: Check 1 must work "on fakes in CI and then on staging with real vendors". Started by the integrator on Dec 9, 2026; it has not passed yet.

**On fakes: passing.** `apps/server/test/check1.test.ts` composes the edge and the runner as `main.ts` does, in one process on one test database, and replaces only what lies outside Voice: each vendor by its fake from the contracts, under the adapter IDs of the first `vendor_bindings` rows (`composeServices`' `adapters` option), and the kit's token check by a verifier that knows three callers. The organizations' plans, agents, services, opening hours and numbers are set up through `/v1` and `/v1/ops`, as the Voice UI and `drv` will. It runs with the server's tests on Bun and Node 24 in CI.

- **A full inbound call.** The engine's signed webhook reaches the edge, which accepts the call with the organization's agent and greeting; the runner follows the call; the agent calls `findOpenings` and `bookAppointment` through `/mcp` with the call's token, and the appointment is booked; the turns are stored in order and go out as `call.turn` on `/v1/events/stream`, between `call.started` and `call.ended`, with `appointment.created`; the agent's `endCall` hangs up; `/v1/calls/{id}` shows the call ended and completed with its four turns, and the runner's jobs add its recording and summary.
- **Out of minutes goes to the safety net.** For an organization whose managed plan has no voice minutes, the edge rejects the call at the engine with SIP 503, so the carrier sends it to the trunk's disaster recovery URL, the safety net. The call is recorded as ended with the outcome `out_of_minutes`, never answered, and the runner does not follow it.
- **A held callback and "stop calling me".** `takeMessage` with a callback makes a call task that is held for the staff (`outbound_disabled` until outbound is enabled; `docs/briefs/QUESTIONS.md` Q38), as `/v1/call-tasks` shows; `recordPreference` with `withdrawn` puts the caller's number on the do-not-call list, as `/v1/do-not-call` shows.
- **A runner killed mid-call is taken over** (9.3). Each runner copy in this test and the next is a process of its own: its own composition, database pool, LISTEN and jobs. A copy follows a call and stores two turns; then it stops without a write and its process closes, as a crash leaves it, and the call stays up at the engine with no one following it. Another copy takes the call once the lease lapses, under the next epoch, follows it again, stores the next two turns after the first two, and hangs up when the agent asks. `/v1/calls/{id}` shows one call, ended and completed, with its four turns in order.
- **A drained deploy keeps the call** (9.3). The copy that holds a call drains, as `main.ts` does on SIGTERM. It takes no new call, so a call that rings then talks at the engine until the new deployment's copy takes it as it starts. The old copy follows its own call to the end the agent asks for; only then is its drain done and its process closed. Both calls end completed, the first with all its turns.

Each test fails when what it covers is broken: the fakes not given to the lookup, calls allowed by `mayCall`, the runner sending no turns, the organization given minutes, a lapsed lease left untaken, a call taken over numbering its turns from zero, a drain that ends at once, or a draining copy that still takes calls.

**Still to do on fakes** (the integrator's, next): a document with a scanned page uploaded, processed, found by a call's search and deleted with every store verified; an organization's bad key falling back to the operator's default.

**On staging: not run.** It needs W1-INFRA's staging (`infra/runbook.md`) with the vendors' keys in Railway's secret store and `DO_NOT_CALL_HMAC_KEYS` set (`docs/briefs/QUESTIONS.md` Q39), and the operator's trunk, which the test on fakes makes itself because `drv ops prepare carrier` has no carrier step yet (W1-SAFE's row). The kit's side runs only there: its tokens, the organization sync, and the staff emails, which look people up in the kit. "The call shows live in the Voice UI" waits for W1-UI's pull requests in `devresponse/devresponseapps`. The restore drill that replays deletions (`infra/runbook.md`), the load test and the 24-hour soak run on staging too. Then the pilot.
