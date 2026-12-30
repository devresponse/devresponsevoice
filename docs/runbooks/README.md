# Runbooks

Every runbook in the repository: what each alert pages with, which runbook covers each situation of design 13.1 and 13.4, and each package's own `runbook.md`. Owned by W1-OPS (AGENTS.md "Where things go"). A new runbook starts from [the template](template.md). Each package's runbook lives in its own folder as `runbook.md` (AGENTS.md rule 4), and the integrator adds its row to "Every package's runbook" when the package merges. `modules/ops/observability/test/runbooks.test.ts` fails when a file in this folder isn't linked from this page, or when a link or anchor here doesn't resolve.

## Alerts that page

| Page subject | Rule | Runbook |
| --- | --- | --- |
| `[DevResponse Voice] switch:<name>` | `dead_mans_switch` | [dead-mans-switches.md](dead-mans-switches.md) |
| `[DevResponse Voice] probe:<engine>:<carrier>` | `probe_failed` | [probe-failed.md](probe-failed.md) |
| `[DevResponse Voice] burn:<slo>` | `slo_fast_burn` | [slo-fast-burn.md](slo-fast-burn.md) |
| `[DevResponse Voice] safety_net:calls`, `log:safety_net_unknown_numbers` | `safety_net_took_calls` | [safety-net-took-calls.md](safety-net-took-calls.md) |
| `[DevResponse Voice] log:breaker_could_not_move` | `breaker_could_not_move` | [breaker-could-not-move.md](breaker-could-not-move.md) |
| `[DevResponse Voice] log:do_not_call_unknown_key` | `do_not_call_unknown_key` | [do-not-call-key-dropped.md](do-not-call-key-dropped.md) |
| `[DevResponse Voice] volume:postgres` | `database_volume` | [infra: the database is full](../../infra/runbook.md#the-database-is-full-134) |
| The paging tool's own heartbeat check | (the evaluator's heartbeat) | [heartbeat-quiet.md](heartbeat-quiet.md) |

## Incidents

When callers are affected, whatever the cause:

1. Open the runbook the page names, or the row below that fits.
2. Post on the status page (H1, a human task: until it exists, email the affected organizations' owners) what callers notice and since when. No caller's number, name or words.
3. Fix, confirm with the runbook's "How to confirm", and post that it's over.
4. Within a week, write down what happened and what changes, in the owning package's runbook or a design question.

### Vendor outages (design 13.1)

| Situation | Runbooks |
| --- | --- |
| OpenAI is down | [failover: a breaker opened and work moved](../../modules/ops/failover/runbook.md#a-breaker-opened-and-work-moved-vendorfailover-switched-by-auto) and [nothing moved](../../modules/ops/failover/runbook.md#a-breaker-opened-and-nothing-moved-paged-manual_mode-no_ready_adapter-no_capacity-switch_failed); [the safety net took calls](safety-net-took-calls.md); [engine-gptlive](../../packages/adapters/engine-gptlive/runbook.md); LLM jobs: [llm-openai](../../packages/adapters/llm-openai/runbook.md). Moving inbound to Ultravox or ElevenLabs: not yet written (W3-UV, W3-EL, phase 3) |
| Our service: edge, database or a bad deploy | [heartbeat-quiet.md](heartbeat-quiet.md); [infra: deploys, promotion and roll back](../../infra/runbook.md#deploys-and-promotion-93); [apps/server](../../apps/server/runbook.md); [db](../../packages/db/runbook.md); [the safety net took calls](safety-net-took-calls.md) |
| Twilio is down | [carrier-twilio](../../packages/adapters/carrier-twilio/runbook.md); [failover](../../modules/ops/failover/runbook.md#a-breaker-opened-and-nothing-moved-paged-manual_mode-no_ready_adapter-no_capacity-switch_failed) (`carrier.numbers` is manual). Outbound to Telnyx: not yet written (W3-TX, phase 3) |
| An organization's own Twilio account | [credentials: own carrier account not answering](../../modules/ops/credentials/runbook.md#organizations-own-carrier-account-is-not-answering); [failover: an organization's own account opened](../../modules/ops/failover/runbook.md#an-organizations-own-account-opened) |
| OpenAI outbound SIP or Twilio termination only | [carrier-twilio: termination calls refused (Out-A)](../../packages/adapters/carrier-twilio/runbook.md#termination-calls-refused-out-a); [credentials: trunk termination passwords](../../modules/ops/credentials/runbook.md#trunk-termination-passwords). Out-B taking the calls: not yet written (W2-DIAL) |
| Railway | [infra: backups](../../infra/runbook.md#backups-44-77), [restore to a chosen minute](../../infra/runbook.md#restore-to-a-chosen-minute-77-restores) and [drill](../../infra/runbook.md#drill-nf-17-card-w1-infra). Restoring into AWS: not yet written (W3-AWS, phase 3) |
| Email or LLM provider | [failover: a breaker opened and work moved](../../modules/ops/failover/runbook.md#a-breaker-opened-and-work-moved-vendorfailover-switched-by-auto); [email-resend](../../packages/adapters/email-resend/runbook.md), [email-ses](../../packages/adapters/email-ses/runbook.md), [email-postmark](../../packages/adapters/email-postmark/runbook.md), [llm-anthropic](../../packages/adapters/llm-anthropic/runbook.md), [llm-openai](../../packages/adapters/llm-openai/runbook.md) |
| Embeddings or storage provider | [knowledge: a re-embed after an embeddings switch](../../modules/knowledge/service/runbook.md#a-re-embed-after-an-embeddings-switch); [failover](../../modules/ops/failover/runbook.md#see-where-things-stand) (operator switch); [storage-r2](../../packages/adapters/storage-r2/runbook.md), [storage-s3](../../packages/adapters/storage-s3/runbook.md), [embed-openai](../../packages/adapters/embed-openai/runbook.md) |
| Search index service | [knowledge: searches fall back to Postgres](../../modules/knowledge/service/runbook.md#searches-fall-back-to-postgres), [the outbox is behind](../../modules/knowledge/service/runbook.md#the-search-index-outbox-is-behind). turbopuffer and Kosha: not yet written (W3-TPUF, W3-KOSHA, phase 3) |

### Other situations (design 13.4)

| Situation | Runbooks |
| --- | --- |
| The database is full | [infra: the database is full](../../infra/runbook.md#the-database-is-full-134): the volume's size and growth on Railway, the largest tables, and what each nightly purge removes; the dead man's switches that stop first ([dead-mans-switches.md](dead-mans-switches.md)) |
| A deploy is stuck | [infra: deploys and promotion](../../infra/runbook.md#deploys-and-promotion-93); [apps/server: a deploy hangs on stop](../../apps/server/runbook.md#a-deploy-hangs-on-stop); [db: a migration failed](../../packages/db/runbook.md#a-migration-failed); [calls/runner: deploying runners](../../modules/calls/runner/runbook.md#deploying-runners) |
| A bad prompt has gone live | [org-api: a bad prompt has gone live](../../modules/core/org-api/runbook.md#a-bad-prompt-has-gone-live-134): the platform's rules roll back with the image; one organization's agent is put back through `/v1/agents/{id}` acting as the organization |
| The parser keeps getting killed | [parser](../../modules/knowledge/parser/runbook.md#the-parser-keeps-getting-killed-134) |
| Restore to a point in time | [infra: restore to a chosen minute](../../infra/runbook.md#restore-to-a-chosen-minute-77-restores) (the deletion log replays before traffic resumes); [knowledge: after a point-in-time restore](../../modules/knowledge/service/runbook.md#after-a-point-in-time-restore) |

## Every package's runbook

| Runbook | Owner | Covers |
| --- | --- | --- |
| [apps/server](../../apps/server/runbook.md) | F4 | A role that won't start, health checks, deploys that hang |
| [infra](../../infra/runbook.md) | W1-INFRA | Railway setup, deploys and promotion, backups, a full database, restores, the drill |
| [packages/api-kit](../../packages/api-kit/runbook.md) | F4 | The API's shared plumbing |
| [modules/appointments/service](../../modules/appointments/service/runbook.md) | W1-APPT | Availability, bookings, callbacks |
| [modules/billing/service](../../modules/billing/service/runbook.md) | W4-BILL | The catalog, credits, limits |
| [modules/calls/runner](../../modules/calls/runner/runbook.md) | W1-RUN | Following calls, leases, transfers and hang-ups |
| [modules/calls/setup](../../modules/calls/setup/runbook.md) | W1-SETUP | Call setup, carrier webhooks, calls sent to the safety net |
| [packages/contracts](../../packages/contracts/runbook.md) | F3 | Contracts and fakes |
| [packages/core](../../packages/core/runbook.md) | F2 | Logging, settings, metrics helpers |
| [modules/ops/credentials](../../modules/ops/credentials/runbook.md) | W1-CRED | Organizations' keys, the operator's keys, KMS, trunk passwords |
| [packages/db](../../packages/db/runbook.md) | F2 | Migrations, roles, row-level security |
| [modules/webhooks/service](../../modules/webhooks/service/runbook.md) | W1-EVT | Live event streams and webhooks |
| [modules/ops/failover](../../modules/ops/failover/runbook.md) | W1-FAIL | Breakers and switches |
| [packages/jobs](../../packages/jobs/runbook.md) | F5 | Queues, dead letters, schedules |
| [modules/knowledge/service](../../modules/knowledge/service/runbook.md) | W1-KNOW | Search, documents, deletions, the search index |
| [modules/ops/observability](../../modules/ops/observability/runbook.md) | W1-OPS | SLOs, the metric store, the evaluator, probes, the daily digest |
| [modules/core/org-api](../../modules/core/org-api/runbook.md) | W1-API | Organizations, numbers, greetings, retention and purges |
| [modules/calls/consent](../../modules/calls/consent/runbook.md) | W2-CONS | Consent records, the do-not-call list, rotating its key and a leaked key |
| [modules/calls/tasks](../../modules/calls/tasks/runbook.md) | W2-TASK | Call tasks, held callbacks, tasks stuck in progress |
| [modules/knowledge/parser](../../modules/knowledge/parser/runbook.md) | W1-PARSE | Document parsing in its own role |
| [modules/calls/safety-net](../../modules/calls/safety-net/runbook.md) | W1-SAFE | The carrier's safety net, its map and voicemails |
| [modules/calls/tools](../../modules/calls/tools/runbook.md) | W1-TOOLS | The tool server |
| [modules/core/uploads](../../modules/core/uploads/runbook.md) | W1-UPL | Signed uploads |
| [carrier-twilio](../../packages/adapters/carrier-twilio/runbook.md) | W1-TW | Twilio |
| [engine-gptlive](../../packages/adapters/engine-gptlive/runbook.md) | W1-OA | OpenAI's live voice engine |
| [email-postmark](../../packages/adapters/email-postmark/runbook.md), [email-resend](../../packages/adapters/email-resend/runbook.md), [email-ses](../../packages/adapters/email-ses/runbook.md) | W1-SUPA | Email |
| [billing-stripe](../../packages/adapters/billing-stripe/runbook.md), [billing-authorizenet](../../packages/adapters/billing-authorizenet/runbook.md) | W4-BILL | Payments |
| [llm-anthropic](../../packages/adapters/llm-anthropic/runbook.md), [llm-openai](../../packages/adapters/llm-openai/runbook.md) | W1-SUPA | LLM jobs |
| [kms-aws](../../packages/adapters/kms-aws/runbook.md) | W1-CRED | AWS KMS |
| [embed-openai](../../packages/adapters/embed-openai/runbook.md), [embed-cohere](../../packages/adapters/embed-cohere/runbook.md), [embed-voyage](../../packages/adapters/embed-voyage/runbook.md), [embed-http](../../packages/adapters/embed-http/runbook.md) | W1-SUPB | Embeddings |
| [storage-r2](../../packages/adapters/storage-r2/runbook.md), [storage-s3](../../packages/adapters/storage-s3/runbook.md), [s3-api](../../packages/adapters/s3-api/runbook.md) | W1-SUPB | File storage, the deletion log |
| [search-postgres](../../packages/adapters/search-postgres/runbook.md) | W1-KNOW | The Postgres search index |
| [phase0](../../phase0/runbook.md) | P0-1 | Phase 0 checks |
| [toolchain/ci](../../toolchain/ci/runbook.md), [toolchain/composition](../../toolchain/composition/runbook.md), [toolchain/testing](../../toolchain/testing/runbook.md) | F1 | CI, the composition check, the shared test API |

### Not yet written

The 13.1 and 13.4 rows above marked "not yet written", each with the package that should write it. Packages of later waves add their own `runbook.md`; the integrator adds its row here when it merges.
