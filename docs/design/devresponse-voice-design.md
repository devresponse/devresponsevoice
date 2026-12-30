# DevResponse Voice: inbound and outbound AI calls

Version 1 · Dec 3, 2026 · approved design · nothing built yet

This is the single document for DevResponse Voice. It designs inbound calls, outbound calls, the agent's tools and knowledge, vendor fallbacks, the API surfaces and billing, and it holds the build plan for parallel agents (section 20) and the supporting evidence (appendices). It is built for the least code that runs these features. DevResponse Voice lives in a new repository with new packages.

Items marked *(verify)* are vendor behaviour taken from vendor documentation. Phase 0 tests them before anything depends on them ([section 19](#19-to-verify-in-phase-0)). Effort and size figures are estimates.

**Terms.**

| Term | Meaning | Database / API |
| --- | --- | --- |
| DevResponse Voice | The product: AI phone agents for inbound and outbound calls. DevResponse is the brand | CLI `drv`; packages `@devresponse/voice-*` |
| DevResponse Kit | The platform that owns people, sign-in, organizations, roles and user administration. Voice trusts its tokens | Kit `/api/v1`, JWKS |
| Voice UI | The screens for DevResponse Voice: a DevResponse Kit satellite built from the shared-session app (`app-shared`, option C) | Next.js; `app/[locale]/(secure)/app/voice/**` |
| Organization (org) | A customer account: its numbers, agents, contacts, calls and settings. It is the DevResponse Kit organization; Voice uses the kit's organization ID. Every customer-owned row belongs to one organization | `orgs`, `org_id`; `/v1/org` |
| Agent | The AI that answers and places an organization's calls, with its voice, languages, greeting, instructions and tools | `agents`; `/v1/agents` |
| Organization facts | Hours, closures, services and FAQs an agent answers from | `org_facts` |
| Knowledge base (kb) | An organization's documents, split into chunks with their vectors, that the agent searches during calls. Its database tables share the short prefix `kb_`, for knowledge base | `kb_docs`, `kb_chunks`, `kb_vectors`, `kb_index_state`, `kb_index_outbox`; `/v1/knowledge` |
| Organization credentials | An organization's own OpenAI and Twilio keys, used instead of the operator's defaults | `credentials`; `/v1/credentials` |
| Search index | Where knowledge chunks are indexed and searched by keyword and by vector: Postgres, turbopuffer or Kosha, behind one interface | `SearchIndex`; dependency `search.index` |
| Parser | The service that opens uploaded files: a container with no secrets, one file at a time under time and memory limits (7.7) | `ROLE=parser`; `DocumentExtractor` |
| Operator | The platform operator who runs DevResponse Voice and owns the default vendor keys: a kit super admin, or a person a super admin named in DevResponse's own organization, holding `voice.ops.*` permissions | `/v1/ops` |

---

## Contents

1. [Summary](#1-summary)
2. [Requirements](#2-requirements)
3. [Design principles](#3-design-principles)
4. [Options evaluated](#4-options-evaluated)
5. [Language and technology](#5-language-and-technology)
6. [Architecture](#6-architecture)
7. [Vendors, fallbacks and credentials](#7-vendors-fallbacks-and-credentials)
8. [Data model](#8-data-model)
9. [Call flows](#9-call-flows)
10. [API surfaces](#10-api-surfaces)
11. [Outbound rules](#11-outbound-rules)
12. [Security and privacy](#12-security-and-privacy)
13. [Reliability, capacity, cost and operations](#13-reliability-capacity-cost-and-operations)
14. [Billing](#14-billing)
15. [Code size](#15-code-size)
16. [Testing and drills](#16-testing-and-drills)
17. [Roadmap](#17-roadmap)
18. [Decisions](#18-decisions)
19. [To verify in phase 0](#19-to-verify-in-phase-0)
20. [Build plan for parallel agents](#20-build-plan-for-parallel-agents)
21. [Text chat](#21-text-chat)
22. [QR codes](#22-qr-codes)

Appendices: [A. Bun check](#appendix-a-bun-check) · [B. Facts carried over from the current product](#appendix-b-facts-carried-over-from-the-current-product) · [C. Architecture review record](#appendix-c-architecture-review-record)

---

## 1. Summary

**Shape.** One TypeScript service on **Bun + Hono** (the approved backend), with two roles, `edge` and `runner`, runs as Docker containers on Railway with one Postgres database. A third role, `parser`, opens uploaded files in its own container. The same code also runs on Node 24, which is the runtime fallback.

- **No audio on our servers.** Twilio's SIP trunk carries calls straight to OpenAI GPT-Live. For outbound calls, GPT-Live dials out through the same trunk (Out-A), or Twilio dials and then bridges the call to GPT-Live (Out-B).
- **What our code does.** It answers the call webhook, holds a listen-and-steer connection to each call, runs the agent's tools on a tool server, and keeps the record.
- **A safety net outside our systems.** If Voice can't answer a call (our service, database or every engine is down) or the organization is out of minutes or suspended, the carrier itself forwards the call to the organization's backup number, or else takes a voicemail. Callers never hear a dead line or a busy signal because of us.
- **API only.** Everything people do goes through one HTTP API, `/v1`. The Voice UI, the CLI and any future UI are clients of that API, with no other way into Voice's data.
- **Two databases.** The kit's Postgres (on Neon) holds people, organizations and admin data. Voice's Postgres (on Railway) holds everything about calls and is reached only by the Voice backend.
- **UI and identity from DevResponse Kit.** The Voice UI is a kit satellite on the kit's shared session (option C). The kit owns people, sign-in, organizations, roles and user administration; Voice accepts the kit's tokens.
- **Uploaded files are untrusted.** They are typed by their bytes and opened only in the parser container, which holds no secrets, under time and memory limits. Each knowledge document reports its progress as events, and deleting one removes every copy, from backups within 30 days (7.7).

**No vendor lock-in.** Every external vendor sits behind an interface with a second implementation in code, switched on by a failover mechanism. Only one vendor per dependency runs live. There are three levels:

| Level | Meaning |
| --- | --- |
| **Coded** | The adapter exists and passes the same contract tests as the primary |
| **Ready** | Account and configuration exist; failover switches to it automatically or by one command; it carries no traffic |
| **Live** | It carries production traffic. Only the primary is ever Live |

| Dependency | Live | Fallbacks | Ready from |
| --- | --- | --- | --- |
| Outbound method | Out-A | Out-B (same vendors) | **Day one, automatic** |
| Email | Resend | Amazon SES, then Postmark | **Day one, automatic** |
| LLM jobs (summaries, translation) | OpenAI | Anthropic | **Day one, automatic** |
| Voice engine | OpenAI GPT-Live | **Ultravox, then ElevenLabs** | Ultravox: end of phase 3. ElevenLabs: Coded by end of phase 3, made Ready when an Enterprise plan or a customer needs it |
| Last resort for inbound calls | Voice | **Safety net at the carrier**: forward to the organization's backup number, else voicemail | **Day one, automatic** |
| Carrier | Twilio | Telnyx | End of phase 3 |
| Host and database | Railway (Docker) | AWS ca-central-1 (same images), restored from backups at a second provider | Coded by end of phase 3; continuous backups from phase 1 |
| Embeddings, storage, DNS | One provider each | A second adapter each | Coded by end of phase 3 |
| Knowledge search index | Postgres (full-text + pgvector) | **turbopuffer, then Kosha** | turbopuffer Ready by end of phase 3; Kosha Coded. When either runs live, Postgres is the automatic fallback |
| Payments | Stripe | **Authorize.net** | Coded by end of phase 4 ([billing design](billing-design.md)) |

Every fallback is Coded by the end of phase 3, except payments, which arrive with billing in phase 4. A fallback is made Ready only when it can carry the load it would receive, which is why ElevenLabs (4–40 calls at once below Enterprise) stays Coded until needed. Switching back to a primary is always manual. Existing phone numbers stay with the carrier that holds them, so a carrier switch covers new numbers, outbound calls and SMS.

**Organization credentials.** Each organization can store its own OpenAI and Twilio API keys, loaded on demand for every call and job. If an organization has no key, or its verified key later fails, the platform operator's system-wide default keys from environment variables are used.

**Outbound.** Callbacks, booking reminders and campaigns are allowed under the confirmed legal rules, which the rules engine enforces. Defaults per organization:

| Setting | Default |
| --- | --- |
| Monthly outbound share of included minutes | 50% |
| Calls at once | 2 |
| Calls a day | 50 |
| Auto-callback when a caller asks for a call back | On |

**Billing.** Billing is its own phase (phase 4). Organizations buy monthly or yearly plans in Canadian dollars and pay for usage past their allowance. We rate usage in our own ledger, and Polar, a merchant of record, collects payment, issues invoices and handles sales tax. Until phase 4, organizations run on managed plans with operator-set allowances. See [section 14](#14-billing).

**Tool path.** Phase 0 measures two ways of running the tools during a call. In one, the engine's own model calls our tool server (Responses delegation). In the other, our runner answers each question itself (client delegation). Responses delegation is built unless client delegation is at least 300 ms faster at the median, because with Responses the tools keep working while a runner restarts.

**Cost and size.**

| Measure | Estimate |
| --- | --- |
| Inbound, per connected minute | ~US$0.054 |
| Outbound (Out-A), per connected minute | ~US$0.061 |
| Railway, per month | ~US$110–380 |
| Synthetic probe calls, paging and status page | ~US$475 a month for the probe calls every 5 minutes, both legs, plus paging and the status page; decided again before production (13.4) |
| Continuous backups (WAL-G to R2 from phase 1; a copy at a second provider from phase 3) | ~US$10–20 a month |
| Code | About 19,650 lines of TypeScript, plus the Voice UI screens |
| Effort, one developer | 34 to 46 weeks |
| Inbound in production | After phase 1, about 14 to 19 weeks, with a pilot of 2–3 organizations after about 10 to 11 weeks |

---

## 2. Requirements

### 2.1 Inbound

| ID | Requirement |
| --- | --- |
| IN-1 | A caller dialling an organization number reaches that organization's AI agent. Before the organization's own greeting, a fixed notice says it's an AI and that the call is recorded: "Hello, this is the automated assistant for {organization}. This call is recorded." No organization can remove or reword it. The agent answers in the caller's language (English and French first; the French wording of the notice awaits approval) |
| IN-2 | It answers from the organization's facts (hours, closures, services, FAQs) and its knowledge base |
| IN-3 | It takes messages, finds openings, books, reschedules and cancels appointments, and records text consent |
| IN-4 | It transfers to a staff number, and offers to take a message when the transfer fails |
| IN-5 | Appointment changes need a keypad PIN or a texted code |
| IN-6 | It hangs up after the goodbye, after 75 s of silence, and at the plan's call limit, after a warning. The limit is 30 minutes unless the plan sets another (14.3) |
| IN-7 | Blocked callers get SIP 603 and a number not served gets 404. An organization that is out of minutes or suspended is passed to its safety net (IN-10) |
| IN-8 | Each call leaves a record: transcript, recording, summary, outcome and billed seconds |
| IN-9 | Browser calls (WebRTC) reach the same agent (later phase) |
| IN-10 | **Safety net.** When Voice can't answer a call (our service, database or every engine is down) or the organization is out of minutes or suspended, the carrier forwards the call to the organization's backup number, or, without one, plays a short message in the organization's language and records a voicemail. It runs at the carrier and works with Voice completely down. Voicemails are imported as messages once Voice is back |

### 2.2 Outbound

| ID | Requirement |
| --- | --- |
| OUT-1 | An owner or admin can have the AI call a contact back, now or at a set time, with a purpose |
| OUT-2 | Automatic reminder and confirmation calls for bookings, opt-in per organization |
| OUT-3 | Campaigns to consented lists, including selling and surveys, under rules L-1 to L-7 |
| OUT-4 | Outcomes: completed, voicemail, no answer, busy, failed, opted out |
| OUT-5 | When the contact calls back, the inbound agent knows about the outbound call |
| OUT-6 | The callee's identity is confirmed before any details; tools are limited to the call's subject |
| OUT-7 | Out-A and Out-B are interchangeable implementations of one interface, ordered by configuration. A call fails over automatically to the next route if the attempt failed before the phone rang |
| OUT-8 | When a caller asks to be called back, a callback task is created and runs on its own (on by default; owners can turn it off) |

### 2.3 Compliance (confirmed; enforced in code)

| ID | Rule |
| --- | --- |
| L-1 | Consent per organization, number and purpose, with proof: time, source, wording, call or message |
| L-2 | A do-not-call list that survives contact deletion and is kept 1 year. "Stop calling me" is honoured during the call |
| L-3 | Calls only in the callee's local window: weekdays 9:00–20:30, weekends 10:00–18:00. An organization may narrow it, never widen it |
| L-4 | The opening names the organization, says it's an AI and that the call is recorded, then confirms identity. In Canada it gives a callback number and an email or mailing address, repeated after 60 s |
| L-5 | Every call starts from an organization action or list, with consent attested; each organization accepts the outbound terms |
| L-6 | Selling needs express consent (Canada) or prior express written consent (US), an internal do-not-call list, and a National DNCL scrub and registration. Bought lists are refused |
| L-7 | US: at most 3 artificial-voice calls in 30 days to a residential line without consent; selling only 8:00–21:00 |

### 2.4 Platform

| ID | Requirement |
| --- | --- |
| NF-0 | **No vendor lock-in.** Every external vendor dependency has at least two implementations from different companies in code, behind one interface. Switching is configuration, done by the failover mechanism, with no code change or redeploy. Every fallback is Coded by the end of phase 3 |
| NF-0a | Only one vendor per dependency runs live. There is no live load balancing between vendors and no second live cloud |
| NF-0b | Each fallback passes the primary's contract tests in CI and is exercised on staging monthly |
| NF-1 | No call audio passes through our servers; our deploys and crashes drop no call |
| NF-2 | The least code and the fewest moving parts for each feature |
| NF-3 | No fixed ceiling: each layer grows by adding copies, engines or carriers |
| NF-4 | The lowest all-in cost per answered minute |
| NF-5 | Each organization's own OpenAI and Twilio keys are loaded on demand, falling back to the operator's default keys from environment variables when the organization has none or its key fails. The phone carrier is the exception: the operator's account holds none of the numbers in an organization's own Twilio account, so while that account can't be used, the organization's texts and outbound calls wait for it and its owners are told at once (7.5). Required in phase 1 |
| NF-6 | Outbound can never starve inbound: minutes, concurrency and the engine account's limit |
| NF-7 | Termination trunks can't be used for toll fraud |
| NF-8 | Every organization row is protected by Postgres row-level security |
| NF-9 | Audit log, retention settings and a path to SOC 2 |
| NF-10 | Portable: Docker images, standard Postgres, S3-compatible storage, infrastructure and DNS as code. No host-only features. AWS ca-central-1 is used if a customer requires a Canadian data centre |
| NF-11 | **API only.** The Voice UI, the CLI and every future UI work only through the public HTTP API (`/v1`, and `/v1/ops` for the operator). No UI reads the database, calls internal functions or gets a private endpoint. Anything a UI can do, a scoped API key can do through the same endpoint |
| NF-12 | The backend is TypeScript on Bun with Hono (approved). Node 24 runs the same code as the runtime fallback |
| NF-13 | **Identity from DevResponse Kit.** People, sign-in, organizations, memberships, roles, invitations, API keys and user administration live in the kit. Voice has no users, passwords or sessions of its own; it verifies kit-issued tokens |
| NF-14 | **Voice UI = kit satellite, option C.** Every Voice screen, now and later, is built in one DevResponse Kit satellite based on `app-shared`: the kit's shell, components and languages on the kit's shared session cookie and `auth` schema. This is the default for all future Voice UI work |
| NF-15 | **Two databases.** The kit's Postgres holds people, organizations, roles and admin data. Voice's Postgres holds Voice data and is reached only by the Voice backend, so every other reader goes through the Voice API. No connection, query, foreign key or credential crosses between them |
| NF-16 | **Operated to SLOs** (13.4): synthetic probe calls, paging on caller-facing failures, a runbook for each outage in 13.1 |
| NF-17 | **Durable from day one.** Continuous backups with point-in-time restore from phase 1; at most about 1 minute of data lost; a restore drill before inbound goes to production |
| NF-18 | **Pluggable knowledge search.** Keyword and vector search over organizations' knowledge sit behind one `SearchIndex` interface, with adapters for Postgres, turbopuffer and Kosha (7.6). Postgres stays the system of record, so any index can be rebuilt from it without re-embedding |
| NF-19 | **Uploaded files are hostile until checked.** Their type comes from their bytes, not the declared type, and they are opened only in a separate container with no secrets, each file under time and memory limits (7.7) |
| NF-20 | **Deletion reaches every copy.** Deleting a document removes it from Postgres, the search index and both object stores, with a record that proves it. Backups expire within 30 days, and a restore re-applies deletions before service resumes (7.7) |
| NF-21 | **Screens, API and MCP show the same data.** Every Voice screen and mockup shows only data that a `/v1` or `/v1/ops` operation returns and the matching MCP tool (10.11) can reach, and the same figure is identical in all three. A figure the API can't return is added to the API and to an MCP tool before it goes on a screen. Not negotiable (Yuri, December 28, 2026). It sharpens NF-11 |

---

## 3. Design principles

1. **The carrier and the voice engine handle media; we handle decisions.** Our code decides whether a call happens and with what instructions and tools, and keeps the record.
2. **Two implementations, one live.** Code never names a vendor. It asks for the active adapter of a dependency.
3. **The fallback vendors shape the interfaces too.** Phase 0 smoke-tests every fallback vendor before the interfaces are frozen.
4. **Fail over only where repeating is harmless:** before an inbound call is accepted, before an outbound call rings, or before a job's side effect.
5. **One stateful dependency.** Postgres holds the data, queues, leases and the command channel. There is no Redis.
6. **Stateless by default.** Call setup and the tool server keep nothing in memory, and a call's state lives in Postgres.
7. **Rules are pure functions** that can be tested without a phone.
8. **API only.** The API is the product. The Voice UI, the CLI and integrations are clients of `/v1`, held to the same auth, validation, rate limits and audit as any API key. Rules live behind the API, never in a UI.

---

## 4. Options evaluated

### 4.1 Inbound transport

| Option | Audio on our servers | Cost per minute (US) | Verdict |
| --- | --- | --- | --- |
| **Twilio SIP trunk → GPT-Live, plus a sideband per call** | No (copies only) | $0.0534 | **Live** |
| TwiML `<Dial><Sip>` to GPT-Live | No | $0.0625 | Used as the bridge in Out-B |
| Twilio Media Streams relay | Yes | $0.0629 | Rejected: our deploys would drop calls |
| Twilio Agent Connect | Yes | $0.0629 | Rejected |
| ConversationRelay with a text model | Text | ~$0.079 + tokens | Rejected: not speech to speech |
| OpenAI Realtime over SIP | No | ~$0.071 | Optional overflow when GPT-Live is at its limit; same vendor, so not a fallback |
| LiveKit or Pipecat media layer | Third party | +$0.013 | Kept in reserve for engines without SIP |
| **Non-OpenAI engines over SIP: Ultravox, ElevenLabs** | No | $0.058 / $0.095 | **Fallback engines, both coded; Ultravox Ready** |

The two fallback engines compared:

| | Ultravox (fallback 1) | ElevenLabs (fallback 2) |
| --- | --- | --- |
| SIP in from our trunk | ✔ | ✔ |
| Outbound over SIP | ✔ *(verify)* | ✔ *(verify)* |
| Calls at once | No cap on Pro ($100/month); 5 on pay-as-you-go | 4–40 below Enterprise |
| Cost per minute | ~$0.058 | ~$0.095 |
| Tools | HTTP tools | Webhook and MCP tools |
| Keypad | Digits arrive as text | Digits reach the model |
| Greeting | First-message setting | `first_message` |

Ultravox comes first because it can absorb GPT-Live's full traffic at a similar price, and it is made Ready by the end of phase 3. ElevenLabs is the second fallback. Its capacity is limited below Enterprise, so it stays Coded (contract-tested in CI) and is made Ready only when an Enterprise plan or a customer needs it. When both OpenAI and Ultravox are down, the safety net (IN-10) takes the calls. On both fallback engines the keypad digits pass through the engine's model (as text on Ultravox) instead of reaching our runner, so PIN-protected changes use a texted code instead.

### 4.2 Outbound methods

| Method | How | Voicemail detection | Outcome signals |
| --- | --- | --- | --- |
| **Out-A: the engine dials** | GPT-Live `POST /v1/live/sessions` with SIP transport to the carrier's termination URI (Ultravox and ElevenLabs place their own SIP calls in the same way) | Ours: audio levels, transcript and beep | Engine events: ringing, answered, failed |
| **Out-B: the carrier dials, then bridges** | Twilio Calls API (or Telnyx Call Control) with answering-machine detection, then `<Dial><Sip>` to the engine, tagged with a task header | Carrier AMD | Carrier statuses |

A route is a combination of method, engine and carrier, such as `A-oa-tw` (Out-A, GPT-Live, Twilio) or `B-tw-uv` (Out-B, Twilio dials, Ultravox). The default order is:

| # | Route | Level |
| --- | --- | --- |
| 1 | A-oa-tw | Live |
| 2 | B-tw-oa | Ready, automatic |
| 3 | A-uv-tw | Ready from the end of phase 3 |
| 4 | A-el-tw | Coded; Ready when ElevenLabs is made Ready |
| 5 | Telnyx variants of the above | Ready from the end of phase 3 |

### 4.3 Tool path during a call

| Option | Our code during a call | Speed | Verdict |
| --- | --- | --- | --- |
| **Responses delegation**: the engine's model calls our tool server (MCP for GPT-Live, HTTPS tools for Ultravox and ElevenLabs) | A stateless tool server | Adds one model step (about +1 s, to measure) | **Built unless client delegation is at least 300 ms faster at the median.** The engine calls our stateless tool server directly, so tools keep working while a runner restarts |
| **Client delegation**: our runner answers each question with its own answer loop (LLM jobs adapter: OpenAI, then Anthropic) | An answer loop in the runner | Skips a model step for search-only answers | **Built only if phase 0 measures it at least 300 ms faster at the median.** Every answer depends on the runner holding the call, so a lost runner silences the agent until another copy takes the lease |
| Facts in the instructions | None | Instant | Always on, for hours, closures, services and FAQs |
| Engine-hosted knowledge stores | None | — | Rejected: it would tie each organization's knowledge to one voice engine. Outside search services are used only behind our own search index interface (7.6) |

The 14 tools are the same functions either way. Only the transport differs. On Ultravox and ElevenLabs, their own models call the HTTPS tools.

### 4.4 State, hosting and topology

| Choice | Picked | Rejected |
| --- | --- | --- |
| Database | One Postgres 18 in our Docker image (pgvector included) on Railway | Redis or BullMQ; host-only database features |
| Queues, leases, commands | Postgres: jobs through pg-boss (`SKIP LOCKED`), lease rows, `LISTEN/NOTIFY` as a wake-up only | A separate broker; a home-grown job queue |
| Host | Railway, all Docker containers | Two live clouds |
| Fallback host | AWS ca-central-1 running the same images, built from Terraform, restored from backups | — |
| Backups | WAL-G continuous archiving from phase 1: daily base backups and WAL shipped continuously to R2, encrypted with our own key, with point-in-time restore, kept 30 days. From phase 3 a copy also goes to a second provider, on the same window | Railway volume snapshots (host-only, recovery point up to a day) |
| Topology | One image with three roles: `edge` and `runner`, at least 2 copies of each, and `parser`, which opens uploaded files with no secrets in its environment (7.7); the Voice UI is a DevResponse Kit satellite that only calls `/v1` for Voice data | A monolith; microservices; a UI with its own Voice backend |
| Knowledge search | A `SearchIndex` interface (7.6) with three adapters: Postgres (full-text + pgvector HNSW, fused by RRF; live), turbopuffer and Kosha. Postgres keeps every chunk and one 1024-dimension vector per chunk and embedding model (all three embedding providers produce 1024 dimensions), so any index can be rebuilt without re-embedding | Engine-hosted vector stores; any search service used without our interface |

### 4.5 Document text extraction

| Option | Verdict |
| --- | --- |
| **JavaScript libraries in our own parser service: unpdf (pdf.js), pdf-inspector, mammoth, tesseract.js** | **Live.** A 200-page, 24 MB PDF read in 0.2–0.5 s on Bun and Node, with no per-page fee, no new company processing customer files, and permissive licences (7.7) |
| Azure AI Document Intelligence Layout, Canada Central (US$10 per 1,000 pages) | **In reserve.** Coded only if the labelled questions show losses on real files. The only managed option found that takes DOCX, returns Markdown and runs in Canada |
| AWS Textract (ca-central-1) | Not chosen: no DOCX, JSON blocks to rebuild, and content may be used to improve the service unless an opt-out policy is set |
| Google Document AI | Not chosen: its Layout Parser has no Canadian region |
| LlamaParse, Mistral OCR and other parsing APIs | Not chosen: no Canadian processing, and LlamaParse leads only on its own vendor's benchmark |
| Docling or Apache Tika beside the service | Not chosen: Docling's CPU image is 4.4 GB and reads 1.2–1.5 pages a second; Tika returns no table structure for PDFs; either adds another language's security advisories to track |
| MuPDF, PyMuPDF, MinerU, Marker, Chandra | Excluded by licence: AGPL, a required public notice, or model weights barred above a revenue cap or for competing services |
| A general multimodal LLM | Not chosen: it can skip or invent a price without saying so |

---

## 5. Language and technology

| | GPT-Live SDK | Ultravox / ElevenLabs | Twilio / Telnyx | MCP server | Many WebSockets per copy | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| **TypeScript / Bun 1.4 + Hono** | ✔ official, typed (tested) | ✔ REST; official ElevenLabs SDK (tested) | ✔ both official (tested) | ✔ official (tested) | ✔ 1,000 sockets in ~40 MB, ~10% of a core | **Approved** |
| TypeScript / Node 24 | ✔ | ✔ | ✔ | ✔ | ✔ 1,000 sockets in ~130 MB, ~16% of a core | **Runtime fallback**: same code, run in CI |
| Go | ✔ official | ✔ REST | ✔ | ✔ official | ✔✔ | Runner-up; port only the runner past ~1,000 calls per copy |
| Python | ✔ official | ✔ | ✔ | ✔ official | ◐ | Not chosen: a second language |
| TypeScript / Deno | ✔ | ✔ | ✔ | ✔ | ◐ | No advantage over Bun |
| C# / .NET | ✘ no GPT-Live in the official library | ✔ REST | ◐ | ✔ | ✔ | Not chosen |
| Rust | ✘ no official OpenAI library | ◐ | ✘ | ✔ | ✔✔ | Not chosen |
| Elixir | ✘ | ◐ | ✘ | ◐ | ✔✔✔ | Best fit for the runner, but no vendor SDKs |
| Java / Kotlin | ◐ *(verify)* | ✔ | ✔ | ✔ | ✔ | No advantage over Go |

| Concern | Choice |
| --- | --- |
| Runtime | **Bun 1.4 (approved)**; Node 24 as the coded fallback. Code uses only web-standard and `node:` APIs (no `Bun.*`), so either runtime runs it unchanged |
| HTTP | **Hono (approved)** with `@hono/zod-openapi`: every route is declared from Zod schemas, which validates requests and generates the OpenAPI 3.1 document (tested on Bun) |
| Database access | Kysely on `pg` (pure JavaScript), with raw SQL for row-level security |
| Knowledge search | `SearchIndex` adapters: Postgres (pgvector 0.8 with iterative index scans, so the organization filter doesn't cut recall, plus full-text search), turbopuffer (`@turbopuffer/turbopuffer`), Kosha (its HTTP API; its TypeScript SDK is in preview) |
| Documents | In the parser service (7.7): unpdf's bundled pdf.js 6.5 with `isEvalSupported: false` (the default `pdfjs-dist` entry fails on Node 24), pdf-inspector for scanned pages, mammoth with turndown for DOCX, yauzl for the ZIP preflight, and tesseract.js with English and French data built into the image. All MIT, BSD or Apache licensed |
| Migrations | Numbered SQL files |
| Jobs | **pg-boss** on `pg`: `SKIP LOCKED` queues with retries, backoff, cron, singleton jobs, throttling and dead letters, inside Voice's Postgres. Leases and the call command channel stay ours |
| Validation | Zod |
| API client | Generated from the OpenAPI document (`openapi-typescript` + `openapi-fetch`). It is the only server-side package that UIs and the CLI may import |
| MCP | `@modelcontextprotocol/sdk` |
| UI | The Voice UI: a DevResponse Kit satellite (Next.js 16, React 19, shadcn/ui, next-intl) based on `app-shared`, option C, using the generated API client |
| Identity | DevResponse Kit: Better Auth sessions, organizations, roles; Ed25519 JWTs verified against the kit's JWKS |
| Infrastructure | Dockerfiles, Railway config, Terraform (AWS), WAL-G, octoDNS; a Twilio Function for the safety net |
| Tests | `bun test`; CI also starts the service on Node 24 and runs the end-to-end call drills against it |
| Telemetry | OpenTelemetry, with manual spans (automatic instrumentation is weaker on Bun); SLOs, synthetic probe calls and paging (13.4) |

---

## 6. Architecture

### 6.1 Picture

```mermaid
flowchart LR
  person["Caller or callee"]
  subgraph live["Live"]
    tw["Twilio<br/>SIP trunk + Calls API"]
    oa["OpenAI GPT-Live"]
    subgraph host["Railway (Docker containers)"]
      edge["edge ×2<br/>call setup · tools · /v1"]
      runner["runner ×2<br/>sidebands · dialer · jobs"]
      parser["parser<br/>uploaded files · no secrets"]
      pg[("Postgres<br/>data · RLS · jobs · leases · pgvector")]
    end
    blob[("Object storage")]
  end
  subgraph fallback["Coded fallbacks, switched on by failover"]
    uv["Ultravox"]
    el["ElevenLabs"]
    tx["Telnyx"]
    aws["AWS ca-central-1<br/>(same images)"]
    others["2nd email · LLM · embeddings · storage · DNS<br/>search index: turbopuffer · Kosha"]
  end
  bk[("WAL-G backups<br/>R2 from phase 1 · 2nd provider from phase 3")]
  sn["Safety net at Twilio<br/>forward to backup number · voicemail"]
  uis["Voice UI (kit satellite) · CLI · future UIs<br/>(API clients only)"]
  kit["DevResponse Kit<br/>people · orgs · roles · JWKS"]
  person <==> tw
  tw <==>|"SIP/TLS + SRTP"| oa
  oa -->|"webhook"| edge
  edge -->|"accept / reject"| oa
  runner <-->|"sideband"| oa
  oa -->|"tools"| edge
  runner -->|"Out-A / Out-B"| tw
  edge --- pg
  runner --- pg
  runner --> blob
  runner -->|"files"| parser
  pg -.-> bk
  tw -.->|"2nd and 3rd origination address"| uv
  tw -.-> el
  uis -->|"HTTPS /v1 only"| edge
  uis -.->|"shared session"| kit
  edge -.->|"verify tokens"| kit
  bk -.->|"restore"| aws
  tw -.->|"every engine fails, or out of minutes"| sn
  linkStyle 0,1 stroke:#2563eb,stroke-width:3px
```

Blue lines carry audio. Dotted lines carry nothing until failover turns them on, apart from the backup stream. The safety net lives at the carrier, so it works when everything in Railway is down.

### 6.2 Components

| Component | Role | Does |
| --- | --- | --- |
| Call setup | edge | Verifies the engine's webhook; resolves the dialled number to an organization; checks block, minutes and hours; recognises Out-B bridges by their task header; mints the call token; writes the call row; accepts with the plan, or rejects with 404 or 603. It answers 503 to pass the call on: to the next engine, and finally to the safety net. Out-of-minutes and suspended organizations get 503 on every engine, so they reach the safety net |
| Tool server | edge | `/mcp` and `/tools/{name}`; checks the call token; runs one tool per transaction as the organization |
| Public API | edge | `/v1` for organizations and `/v1/ops` for the operator; verifies kit tokens; outgoing webhooks, the live events stream and signed upload URLs. The only way in for any UI |
| Call runner | runner | Holds a lease per call; attaches the sideband or follows engine events; saves transcript turns; greeting nudge; speech, silence and beep detection; goodbye and limit hang-ups; keypad PIN; executes commands from tools; finishes the record. With client delegation, it also answers questions |
| Dialer | runner | Claims due tasks; runs the rules engine; reserves minutes; walks the route list; hands the call to the runner |
| Rules engine | library | Pure `mayCall` function |
| Failover mechanism | library + tables | Bindings, health, breakers, automatic switching, operator commands |
| Credential resolver | library + table | The organization's own OpenAI or Twilio credential, else the operator default |
| Knowledge | library + adapters | The document lifecycle, processing and verified deletion (7.7); chunking and embedding; the search index outbox, generations and drift checks; `searchKnowledge` over the active `SearchIndex`, falling back to Postgres (7.6) |
| Parser | parser | Opens uploaded documents and greeting audio, each in a child process with time and memory limits, in a container that holds no secrets; checks the type from the bytes and returns text page by page (7.7) |
| Jobs | runner | On pg-boss: summaries, recording download, reminders, retries, webhook delivery, kit organization sync (6.4), trunk drift checks, safety-net map sync, voicemail import, re-embedding, search index sync and drift checks, document processing and OCR, document purges, storage reconciliation, credential re-checks, retention purges |
| Probes | runner | Synthetic calls and API checks per engine and carrier (13.4); results feed the breakers and the switch-back screen |
| Safety net | Twilio Function | Runs at the carrier, outside our systems: forwards to the organization's backup number, or plays a message and records a voicemail (IN-10) |
| Adapters | library | Two or more per interface |
| Voice UI | kit satellite | Organization screens through `/v1` and operator screens through `/v1/ops`; people, organizations and roles come from the kit |
| CLI (`drv`) | client | Only through `/v1` and `/v1/ops` |

### 6.3 Call token

Each call gets a JWT (HS256, two live keys) naming the organization, agent, call, direction, allowed tools and task. It expires at the call's limit plus 5 minutes and is revoked when the call ends. It travels in the MCP tool's `authorization` field, or in the tool auth header on Ultravox and ElevenLabs. A leaked token opens only one organization's allowed tools on one call. HS256 is deliberate: the same service signs and checks the token, and nothing outside Voice verifies it, so there is no public key to publish.

### 6.4 Two databases

| | Kit database | Voice database |
| --- | --- | --- |
| Holds | People, sessions, organizations, memberships, roles, groups, permissions, invitations, API keys, OAuth clients, admin audit, email outbox | Everything in section 8: Voice settings per organization, agents, numbers, credentials, contacts, calls, transcripts, tasks, consents, do-not-call, usage, jobs, events, call-domain audit |
| Where | Neon, as today | Railway, in our Docker image |
| Connected to by | The kit, and the Voice UI (option C) for its `auth` schema only | The Voice backend only (`edge` and `runner`) |
| Others reach it through | The kit's `/api/v1` | The Voice API, `/v1` and `/v1/ops` |
| Migrations | The kit's | Voice's, in its own repository |
| Backups | The kit's | Voice's (section 13) |

```mermaid
flowchart LR
  subgraph admin["Admin side"]
    kitapp["DevResponse Kit"]
    ui["Voice UI (option C)"]
    kdb[("Kit Postgres<br/>people · orgs · roles")]
  end
  subgraph backend["Voice backend"]
    edge["edge · runner"]
    vdb[("Voice Postgres<br/>calls · agents · data")]
  end
  kitapp --- kdb
  ui -.->|"auth schema only"| kdb
  ui -->|"/v1 API"| edge
  edge --- vdb
  edge -.->|"JWKS · /api/v1 lookups"| kitapp
```

**How the two sides stay consistent without sharing a database**

| Need | How |
| --- | --- |
| Who is calling the Voice API | The kit's token: `sub` (kit user), `org` (kit organization), `scope` (`voice.*`). The kit mints tokens only for members of active organizations, so a suspended organization or a removed member stops reaching Voice within 15 minutes |
| References across the line | `org_id` and user IDs in Voice are plain values, not foreign keys. Voice never joins against kit tables |
| Organization lifecycle | A Voice job every 5 minutes reads each enabled organization from the kit's `/api/v1/organizations/{id}`, a new kit endpoint, using a platform OAuth client. A suspended kit organization is suspended in Voice: inbound calls go to its safety net and outbound tasks pause. The job suspends only on an explicit `suspended` or `deleted` answer, never on a timeout or an error, and alerts the operator after 30 minutes of failed reads. A deleted one is suspended and its Voice data is purged after its retention period |
| People details | Owner emails for credential alerts and names for audit views come from the kit's `/api/v1/users` through the same platform client, cached for 10 minutes. Voice stores only kit user IDs |
| Reporting across both | Through the two APIs; there are no cross-database SQL joins |
| Restores | Each database restores on its own. The 5-minute organization job reconciles any mismatch, and the host runbook restores both |
| Environments | Before production takes calls, staging gets a kit deployment of its own, with its own database, people and platform client, on a domain outside the production kit's cookie domain. Voice checks a token's issuer, so neither environment accepts the other's tokens, and staging never holds a client that reads real people. Until then, staging uses the one kit, with test organizations only (Dec 9, 2026) |
| Availability | Live calls, tools, jobs and outbound need only the Voice database. While the kit is down, signed-in users keep working until their token expires and integrations keep working on cached JWKS. Voice keeps the last-known keys when a JWKS refetch fails. Only new sign-ins and token renewals wait |
| Latency | The Voice UI reads the kit's `auth` schema on every request, so it runs in the same region as the kit's Neon database, and Neon's scale-to-zero is off in production |

Enforcement: the Voice backend's environment holds no kit database URL. A CI check fails the build if one appears, or if any Voice package imports the kit's database code. The Voice UI's environment holds no Voice database or storage credentials (10.8).

## 7. Vendors, fallbacks and credentials

### 7.1 Dependency map

| Dependency | Live | Fallback(s) | Switch | Automatic? | Time to switch |
| --- | --- | --- | --- | --- | --- |
| Voice engine, inbound | GPT-Live | Ultravox, then ElevenLabs once Ready | Extra origination addresses on the trunk, in order. The carrier moves on per call after a 5xx or no answer in ~4 s *(verify)* | Yes, once Ready | Per call |
| Last resort, inbound | Safety net at the carrier | — | Twilio: the trunk's disaster recovery URL, called when every origination address fails, runs a Twilio Function. Telnyx: call forwarding on failure per number *(verify both)* | Always on | Per call |
| Voice engine, outbound | GPT-Live | Ultravox, then ElevenLabs once Ready | Route list | Yes, once Ready | Per call |
| Outbound method | Out-A | Out-B | Route list | Yes, from day one | Per call |
| Carrier | Twilio | Telnyx | New numbers and outbound routes use the fallback. Existing numbers stay with their carrier, and a text always goes out through the carrier that holds its number, waiting while that carrier is down | Outbound yes; new numbers by operator | Minutes |
| Host | Railway | AWS ca-central-1 | Runbook: apply Terraform, deploy the same images, restore the database, repoint webhooks and DNS | Operator | 2–4 h; data loss ≤ 1 min (from phase 3, when the AWS runbook is coded) |
| Database | Postgres on Railway | Restore into AWS | Part of the host runbook | Operator | As above |
| Object storage | Cloudflare R2 | Amazon S3 | New writes go to the fallback; reads try both | Yes | Minutes |
| Embeddings | OpenAI `text-embedding-3-small` at 1024 dimensions | Cohere `embed-v4` or Voyage 3.5, at 1024 dimensions | Switch, then re-embed into a new index generation in the background (7.6); keyword search answers meanwhile | Yes | Immediate for keyword search |
| Search index | Postgres (full-text + pgvector) | turbopuffer, Kosha | To an external index: backfill it from Postgres (no re-embedding), verify counts, then switch. Back to Postgres needs nothing, because Postgres always holds every chunk and vector | Back to Postgres: yes. To an external index: operator | Seconds back to Postgres; minutes of backfill to an external index |
| Document text extraction | Our parser service (`local`) | Azure AI Document Intelligence Layout in Canada Central (`azure_di`), coded only if the labelled questions show losses on real files; it then gets only the flagged documents or pages | `local` handles every document and takes over when Azure fails | Yes, once coded | Per document |
| LLM jobs | OpenAI | Anthropic | Switch; jobs retry | Yes, from day one | Seconds |
| Text chat answers (`llm.chat`, [21](#21-text-chat)) | OpenAI | Anthropic | Switch; the answer in progress falls back to an instant one | Yes | Seconds |
| Email | Resend | Amazon SES, then Postmark | Switch | Yes, from day one | Seconds |
| DNS | One provider | A second, with the zone as code | Apply the zone; change NS records | Operator | Hours |
| Monitoring | One provider | OpenTelemetry export to another | Configuration | Operator | Minutes |
| Payments | Polar | Stripe, then Paddle | New checkouts go to the fallback; existing subscribers move at renewal (14.2). Stripe needs our own tax registrations first, started only when a switch to Stripe becomes likely | Operator | Minutes for new checkouts (Paddle); Stripe after its registrations |
| Runtime | Bun | Node 24, same code | Change the image's base and start command | Operator | One deploy |
| People and sign-in | DevResponse Kit (ours) | — | — | — | — |
| Caller OTP | Our own, over SMS from the carrier that holds the organization's number | — | — | — | — |
| Secrets | Railway's secret store; organization keys wrapped by AWS KMS (ca-central-1) with our own imported key material, escrowed offline | AWS's secret store | Runbook | Operator | Part of the host runbook |

### 7.2 Bindings

Each dependency has one row in `vendor_bindings`:

| Column | Meaning |
| --- | --- |
| `dependency` | For example `voice.inbound`, `voice.outbound`, `carrier`, `outbound.routes`, `email`, `llm.jobs`, `embeddings`, `search.index`, `storage`, `payments` |
| `order` | Adapters in priority order, for example `[gpt-live, ultravox, elevenlabs]` |
| `levels` | Each adapter's level: `coded`, `ready` or `live` |
| `mode` | `auto` or `manual` |
| `active` | The adapter that new work uses |
| `switched_at`, `switched_by`, `reason` | Audit |

Code calls `adapterFor(dependency)`, which reads the binding with a 5-second cache. A switch therefore reaches every copy within seconds, without a redeploy.

### 7.3 Health, breakers and switching

- Every adapter call records success or failure in `vendor_health`, keyed by **adapter and account**: the platform's default account, or one organization's own account.
- **Breakers per account.** A failing organization account (its own OpenAI project or Twilio account) opens only its own breaker. Its calls fall back to the platform's default credential (7.5), except on its own Twilio account, whose texts and outbound calls wait for it instead (7.5 "Resolution"). It never moves the platform binding, so one organization's exhausted quota or suspended project can't switch every customer to a fallback.
- **Breaker rule:** at least 50% vendor-side failures (5xx, timeouts, connection errors) over at least 10 attempts within 60 s opens the breaker for 5 minutes. After that, one probe is allowed through. A failed synthetic probe call or API check (13.4) counts as an attempt. Probes alone never reach 10 attempts in a minute, so three failed probes in a row also open the breaker, on the platform's own account only, about three minutes into an outage. An outage is then caught at night and during the pilot, with little or no traffic. A quota failure (an account with no credit left) on an organization's own account opens that account's breaker at once, since one organization rarely makes 10 attempts in a minute.
- **429s are capacity, not outages.** Rate and concurrency limits don't open the breaker. They shed outbound first (NF-6), and page the operator if inbound is affected.
- **Automatic switch:** when the platform account's breaker opens and the next adapter is Ready with mode `auto`, new work moves to it, but only if the current number of calls at once fits within the fallback's known limit with 20% headroom. Otherwise the operator is paged and calls the fallback can't take go to the safety net (IN-10). Work in progress is untouched.
- **Switch-back is manual.** The Voice UI's operator screens offer it once the primary's probes have passed for 15 minutes, by calling `POST /v1/ops/vendors/{dependency}/switch-back`.
- **Outbound routes** have breakers per route, so a failing Out-A sends calls to Out-B within the same attempt.

What switching on a fallback does:

| Dependency | Operator command | What happens |
| --- | --- | --- |
| `voice.inbound` | `drv ops failover voice.inbound` | `ensureTrunk` reorders the trunk's origination addresses |
| `voice.outbound`, `outbound.routes` | `drv ops failover …` | Reorders the routes |
| `carrier` | `drv ops failover carrier` | New numbers and outbound use Telnyx; texts stay with the carrier that holds their number |
| `email`, `llm.jobs`, `embeddings`, `storage` | `drv ops failover …` | Switches; for embeddings, queues the re-embed |
| `search.index` | `drv ops prepare search.index --adapter turbopuffer`, then `drv ops failover search.index` | Backfills and verifies the external index, then moves searches to it. Falling back to Postgres is automatic |
| Host | — | The restore runbook |

To make a fallback Ready, `drv ops prepare <dependency>` creates its accounts, vendor-side agents, voices, webhooks, trunks and termination credentials.

### 7.4 Levels by phase

| Dependency | Phase 1 | End of phase 3 |
| --- | --- | --- |
| Out-A / Out-B | Ready, auto (Out-B in phase 2) | Ready, auto |
| Email, LLM jobs | Ready, auto | Ready, auto |
| Ultravox | Interface only | **Ready** |
| ElevenLabs | Interface only | **Coded**; Ready when an Enterprise plan or a customer needs it |
| Safety net | **Live from day one** on Twilio | Live; Telnyx's forwarding on failure coded |
| Telnyx | Interface only | **Ready** |
| Embeddings, storage, DNS | Coded | Coded |
| Search index: Postgres | **Live** | Live, and always the automatic fallback |
| Search index: turbopuffer | Interface only | **Ready** |
| Search index: Kosha | Interface only | **Coded**; Ready after a stable release and our load test |
| Document extraction | `local` **Live** | Live; `azure_di` Coded only if the labelled questions show losses (7.7) |
| Runtime (Node 24) | Ready: CI runs it on every merge | Ready |
| Host (AWS) | WAL-G backups to R2 with point-in-time restore, and a restore drill at the phase 1 exit | **Coded**, with a backup copy at a second provider and a restore drill into AWS |
| Payments (Stripe, Paddle) | Managed plans only | Both Coded at the end of phase 4; Paddle can be made Ready at any time, Stripe once its tax registrations are done |

### 7.5 Organization credentials

Each organization may store its own OpenAI and Twilio credentials. Every request to those vendors uses the credential resolved for that organization at that moment. Ultravox, ElevenLabs and Telnyx follow the same pattern once they are coded.

| Piece | Design |
| --- | --- |
| Default credential | `env:openai` and `env:twilio`, read from environment variables at boot: `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN` |
| Organization credentials | A `credentials` row per organization and vendor. Secrets are envelope-encrypted with AES-256-GCM, a data key per row, wrapped by a key in AWS KMS (ca-central-1) created from our own key material, which is escrowed offline. Unwrapped data keys are cached in process memory, so KMS is not on the call path, and the master key never sits in Railway's environment. The OpenAI project ID and the Twilio account SID are stored in the clear |
| Resolution | `credentialFor(org, vendor)` returns the organization's credential when its status is `valid` and its account's breaker is closed (7.3), and otherwise the operator default. That covers both an organization with no key and a verified key that later fails to load or is refused. The phone carrier is the exception. A carrier texts and shows caller ID only from numbers its own account holds, so an organization with its own Twilio account (or Telnyx, once coded) never gets the operator's. While its account can't be used, `credentialFor` refuses, and the organization's texts and outbound calls, reminders and callbacks included, wait until it works again; a caller who needs a texted code uses the keypad PIN or leaves a message. Calls to its numbers arrive through its own account, so they are answered as long as that account is active |
| Cache | Each process caches for 30 s; `NOTIFY credentials_changed` clears every copy at once. A saved key applies from the next call |
| Per call | The credential is fixed when the call starts (`calls.credential_id`), and the accept, sideband, hang-up, transfer and recording download all use it. If a call fails on the organization's key before it's accepted and is still ringing, the retry uses the default. A call that rings in the organization's own OpenAI project is the exception: only that project's key can accept it, so it goes to the safety net, and the organization's trunks move (Trunks) |
| On failure | The credential is marked `invalid`, owners and the operator are alerted, and usage is recorded as `paid_by: deployment`. The organization returns to its own key automatically once a re-check passes. On its own Twilio account nothing falls back: the owners are told at once that its texts and outbound calls wait, also when the account's breaker opens |
| Webhooks | Each credential has a `route_token`. An organization on its own OpenAI project adds `https://<edge>/hooks/openai/{route_token}` as a webhook in that project and pastes its `whsec_` secret into the Voice UI. OpenAI's API can't create this webhook *(verify)* |
| Trunks | An organization's own OpenAI project needs its own trunk, because the project ID is in the SIP address. While the organization's OpenAI key is `invalid`, its trunks point at the operator's project, so its calls ring there and are taken with the default; they point back once a re-check passes (Dec 9, 2026). On an organization's own Twilio account, its trunk, termination credentials and numbers are created there. Twilio allows 100 trunks per account, so past that we use subaccounts |
| Twilio signatures | The auth token is stored, encrypted, to verify Twilio's webhook signatures |
| Validation | On save: OpenAI `GET /v1/models`; Twilio `GET /Accounts/{sid}`. Re-checked daily, and at once after a failure |
| Access | Only holders of `voice.credentials.manage`; every organization owner is emailed; the audit log records it; the API shows only the last 4 characters |

### 7.6 Knowledge search index

Knowledge search sits behind its own interface, `SearchIndex` ([10.6](#106-internal-interfaces)), so the index can be Postgres or an outside search service. Postgres is the system of record for every document, chunk and vector. Any index can therefore be rebuilt from it without re-embedding, and Postgres itself is always a working fallback.

| Adapter | What it is | Level |
| --- | --- | --- |
| `postgres` | Full-text search (`tsvector`) plus a pgvector HNSW index in Voice's own Postgres, fused by reciprocal rank fusion (RRF) in one SQL query | **Live**, and always Ready as the automatic fallback |
| `turbopuffer` | A managed search service on object storage: keyword (BM25), vector and hybrid queries with RRF; one namespace per tenant; writes strongly consistent by default; Canadian regions available (AWS Montreal, GCP Toronto) | **Ready** by the end of phase 3 |
| `kosha` | An open-source (Apache 2.0) search engine on object storage: BM25, vector and hybrid RRF in one call; a hosted service, or self-hosted on our own Railway with R2 | **Coded**. Made Ready only after a stable release and our load test: it is an alpha (version 0.5 in December 2026) |

**How it works**

| Piece | Design |
| --- | --- |
| What we send | Our own chunks and our own vectors, from the embeddings dependency at 1024 dimensions. The services' own chunking and embedding features are not used. That way the embeddings vendor and the index vendor switch independently, and a switch never re-embeds |
| Tenancy | One index space per organization and generation, named `{env}-{org_id}-g{n}` (a namespace on turbopuffer and Kosha), as both services recommend. Tenancy never relies on a filter, and an adapter can't search without an organization |
| Search | `searchKnowledge` embeds the question (cached 10 minutes per organization and text). It asks the active index for the top 8 chunk IDs by hybrid search, with a 300 ms timeout. It then reads those chunks from Postgres under row-level security, which drops any ID the organization doesn't own, and keeps only chunks of `ready` documents, so a document leaves calls the moment its deletion commits (7.7). The result is trimmed to 380 tokens |
| Writes | Every chunk change writes a row to `kb_index_outbox` in the same transaction. A job applies the rows to the active external index: upserts by chunk ID, deletes by chunk or document, and dropping a whole space when an organization is purged. It coalesces rows per document: an upsert that a later delete supersedes is dropped, and an upsert and a delete for one document never share a request. The Postgres adapter needs no writes, because it searches the source tables directly |
| Freshness | A document becomes `ready` (7.7) once its chunks are confirmed in the active index. The age of the oldest unapplied outbox row is a dead man's switch (13.4) |
| Drift | A daily job compares each organization's chunk count, and a sample of IDs, between Postgres and the active index. It re-syncs any organization that differs. The same job lists each organization's files in R2 and S3 and deletes objects that no document or upload owns (7.7) |
| Generations | A new embedding model or an index rebuild writes generation n+1 while generation n keeps answering. During a re-embed, n answers by keyword only, because old and new vectors can't be compared. Each organization flips to n+1 once its counts match, and n is dropped. Documents stay `ready` and send no events during a rebuild; its progress shows on the operator stream, from `kb_index_state` |
| Cold spaces | When a call starts for an organization with documents, the runner asks the index to warm that organization's space, so the call's first search doesn't pay for a cold read *(verify each service's warm-up call)* |
| Failover | An external search that fails or passes its timeout is answered by Postgres instead, and counts toward the breaker (7.3). When the breaker opens, every search moves to Postgres. Pending writes wait in the outbox until the index is back, so nothing is lost |
| Switching to an external index | `drv ops prepare search.index --adapter turbopuffer` creates the spaces and backfills every organization from Postgres. It starts from a mark in the outbox, so writes made during the backfill aren't missed, and then verifies the counts. `drv ops failover search.index` switches. Going back to Postgres is instant |
| Ranking quality | Before an adapter is made Ready, its recall at 8 on a labelled question set must be within 2 points of Postgres (16). Both services offer server-side reranking; that is a later option behind a capability flag |
| Data and privacy | An external index holds organizations' knowledge text and vectors. Its vendor needs a DPA and an entry in the privacy notice before it is Ready (12). turbopuffer can run in a Canadian region when a customer requires it, and Kosha can run on our own infrastructure |

**When to make an external index live.** Postgres is the right index while knowledge is small: a typical organization has a few hundred chunks, and the search runs next to the data with no extra network hop. Switch to turbopuffer when any of these holds:

- the HNSW index strains the Voice database's memory
- search p95 passes 150 ms
- turbopuffer scores clearly better on the labelled question set
- a customer brings a large document collection

The switch is a backfill and one command, not a rewrite. Postgres keeps its HNSW index while an external index is live, so a fallback answers with full quality. If that index is ever dropped to save memory, Postgres answers by keyword alone while it stands in.

### 7.7 Knowledge documents

Organizations upload PDF, DOCX, TXT and MD files of up to 25 MB for their agents to search. Every uploaded file is treated as hostile until it has been checked. This section covers what happens after the upload (10.9): the document's lifecycle and events, text extraction, the parser service that opens files, and deletion. The evidence behind these choices is in `research/Document upload pipeline tradeoffs.md`.

**Lifecycle.** Processing state belongs to the knowledge document, not to the upload. `POST /v1/knowledge/documents` creates the document and queues its processing in one transaction, so every job has a document from its first second, and an upload that is never attached costs nothing.

| Status | Entered when | Stream event | Webhook |
| --- | --- | --- | --- |
| `queued` | The document is attached, or reprocessed after a retryable failure | `knowledge_document.created` (`.updated` on reprocess) | — |
| `processing` | A worker claims the job; `stage` then moves through `extracting`, `chunking`, `embedding` and `indexing` | `knowledge_document.progress` | — |
| `ready` | Its chunks are confirmed in the active search index (7.6) | `knowledge_document.ready` | ✔ |
| `failed` | An error that can't be retried, or automatic retries used up | `knowledge_document.failed` | ✔ |
| `deleting` | `DELETE` is accepted; calls stop using the document at that commit | `knowledge_document.updated` | — |
| Gone (404) | The purge is verified in every store | `knowledge_document.deleted` | ✔ |

Edits to the title or other details send `knowledge_document.updated` and leave the status alone.

- **Five statuses, four stages.** Automatic retries stay inside `processing`, shown as `attempts` and the last `error`. There is no `cancelled` status: deleting a queued or processing document cancels it, because the worker re-reads the status before each stage and before saving chunks. Clients treat statuses and error codes as open lists, so adding one later breaks nothing.
- **Progress.** An event on every stage change, plus a percentage where something can be counted (pages during OCR, chunks during embedding), `null` until the total is known. At most one progress event per document every 3 seconds, never one per page. Upload progress stays in the browser, because the file never passes through our servers.
- **Stream and webhooks.** All six events go on the stream. Only `ready`, `failed` and `deleted` are sent as webhooks, the same split as `campaign.progress` and `campaign.completed`: a progress webhook retried for 72 hours would be stale when it landed.
- **Thin payloads.** ID, status, stage, progress, attempts, counts and the error. Never the title, the file name, extracted text or a signed URL. The UI re-reads the document when an event invalidates it (10.9).
- **Order.** Nothing new is needed, because events are already read in commit order (10.9). Each transaction updates the `kb_docs` row before inserting its event, so one document's events get increasing IDs in commit order.
- **Partial success.** A document with some unreadable pages becomes `ready` with `warnings`, not a status of its own.
- **Rebuilds.** A new index generation (7.6) leaves documents `ready` and silent. Its progress shows on the operator stream, from `kb_index_state`.

**Errors.** Each failure carries a stable `code`, a readable `message`, `retryable` and the `stage` it happened in.

| Kind | Codes |
| --- | --- |
| Final | `unsupported_file_type`, `file_too_large`, `empty_file`, `encrypted_file`, `corrupt_file`, `parse_limit_exceeded`, `no_extractable_text`, `content_too_large`; `malware_detected` is reserved |
| Retryable | `ocr_failed`, `embedding_unavailable`, `search_index_sync_failed`, `processing_timeout`, `internal_error`. Once automatic retries are used up, `POST /v1/knowledge/documents/{id}/reprocess` tries again |

A wrong type, a wrong size or an empty file is refused at `/complete` (10.9), before any document exists.

**Text extraction.** Self-hosted in the parser service, behind the `DocumentExtractor` interface (10.6). In a test on synthetic files these libraries read a 200-page, 24 MB PDF in 0.2–0.5 s with 90–230 MB of memory, with no per-page fee and no new company processing customer files (4.5).

| File | How |
| --- | --- |
| PDF with text | unpdf (pdf.js) extracts each page in reading order, one table row per line, so a price stays beside its service. A table rebuilder replaces this only if it scores better on the labelled questions |
| Scanned PDF pages | pdf-inspector checks every page (not its default sample of 8) and flags pages without a usable text layer. They go to a separate OCR queue with low concurrency: the parser renders each page with pdf.js and reads it with tesseract.js, using English and French data built into the image, with a per-page timeout and a small reused worker pool |
| DOCX | mammoth's HTML, converted to Markdown with turndown, keeps headings, lists, tables and footnotes. Page headers and footers, where businesses often put their phone number and address, are read from the archive directly |
| TXT, MD | Strict UTF-8, with no NUL bytes |
| Password-protected PDF | Fails as `encrypted_file`; the owner uploads an unlocked copy. Passwords are never stored |
| Every file | Normalized before chunking: NFKC, zero-width and bidirectional control characters removed, hidden Word text dropped, so hidden instructions don't reach the agent. Each page records where its text came from (the text layer, or OCR with a confidence), and low-confidence pages add a warning |

- The extracted text is saved with the document's files, so a chunking change never pays for OCR twice. Admins can read it as plain text on the knowledge screen, which is the cheapest check of what the agent will read.
- The labelled question set (7.6) gains real price, hours and address questions in English and French, including scanned Québec documents. That set, not a vendor's leaderboard, decides whether a managed parser is needed.
- **A managed parser in reserve.** If the labelled questions show losses on real customer files, an `azure_di` adapter is coded: Azure AI Document Intelligence Layout in Canada Central, at US$10 per 1,000 pages, which takes DOCX, returns Markdown and deletes files after 24 hours. It gets only the flagged documents or pages, `local` stays its fallback, and like any vendor it needs a DPA and a privacy-notice entry first (12).

**Parser service.** Only the parser opens customer files.

| Piece | Design |
| --- | --- |
| Where | The same image with `ROLE=parser`, as its own Railway service: no database URL, no storage or model keys, reachable only over the private network, one or two files at a time. A runner job downloads the checked file with a byte cap, sends it to the parser and saves the text it returns |
| Each file | A child process started with `node:child_process` (never `Bun.spawn`): an environment holding only `PATH`, the file on stdin, JSON on stdout up to a byte cap, and plain pipes instead of an IPC channel. A timer kills it with `SIGKILL`, and a watchdog that reads its memory from `/proc` kills it past the cap. The container's own memory limit is the backstop *(verify)* |
| Why a separate container | Bun ignores worker threads' memory limits, a timer can't interrupt synchronous parsing, and a child in the runner's container could read the runner's secrets through `/proc`. A crash or a compromise lands where there is nothing to steal; Railway restarts the parser and pg-boss retries |
| Limits, to tune on real files | 60 s per document for text; a per-page timeout for OCR; 512 MB–1 GB per child; images up to about 16 megapixels; the page count checked before extraction; caps on characters and chunks per document. A file whose parse is killed twice fails as `parse_limit_exceeded` and is never retried, so a bomb can't crash-loop the service. A deploying parser finishes the file in hand |
| Greetings | Greeting audio, the other untrusted upload, is converted here too: up to 60 s of audio, converted within 60 s and 512 MB (Dec 9, 2026) |
| Accepted risk | Railway can't block a service's outbound traffic, so a compromised parser could still send out the one file it holds |

**File checks.** The bytes decide the type; the declared type only has to agree.

| Check | Rule |
| --- | --- |
| Type | The declared extension and the type read from the bytes must match. A DOCX must be a ZIP from byte 0 whose `[Content_Types].xml` declares a Word document, with no macro-enabled type and no `vbaProject.bin`. OLE files are refused, which covers legacy `.doc` files and password-protected Word files |
| Polyglots | The whole file is scanned for a second container signature, and a PDF carrying a ZIP or OLE structure after its last `%%EOF` is refused |
| ZIP bombs | Before mammoth sees a DOCX, a preflight with yauzl reads only the archive's directory, with entry sizes validated: at most about 2,000 entries and 200 MB uncompressed in total, a ratio of 100–200:1 for large entries, and no overlapping entries. Nothing is ever extracted to disk |
| XML | A part containing `<!DOCTYPE` is refused (billion laughs, XXE), and so is any relationship with `TargetMode="External"` (mammoth's CVE-2025-11849) except a hyperlink, which mammoth only writes into the text as a link and never follows. Embedded objects are skipped |
| Versions | pdf.js 6.2.108 or later (CVE-2024-4367, CVE-2026-16633) with `isEvalSupported: false`, and no older copy anywhere in `node_modules`; mammoth 1.11.0 or later |
| Malware | No antivirus at launch: macro-enabled, OLE and password-protected files are refused, and originals are served only as attachments. When a customer requires scanning, ClamAV joins as its own service (it needs 3–4 GiB of memory) with macro and encryption alerts on, and processing and downloads wait for its verdict |

**Deletion.** `DELETE /v1/knowledge/documents/{id}` starts a verified workflow, not a row delete.

1. One transaction checks for a legal hold, sets the document to `deleting`, writes a `deletions` row (IDs and the actor, never the title or file name) and the outbox rows, and returns 202 with a `deletion_id`. Searches skip the document from that commit (7.6).
2. A pg-boss job removes the document from the external search index, when one is live, and checks for a count of zero with a consistent read.
3. It deletes `kb_vectors` and `kb_chunks` in batches scoped by `org_id`, comparing the rows deleted with a count taken first, because a delete that row-level security filters away reports zero rows instead of an error.
4. It deletes the document's file prefix (the original, the extracted text and the OCR output) in both R2 and S3, whatever the upload record says, because reads try both stores. It reads each batch's per-key errors, since R2 answers 200 even when a key failed, and confirms a 404 in both.
5. It writes each store's counts and times to the deletion record, clears the content columns, leaving a tombstone with IDs only, and emits `knowledge_document.deleted`. `GET /v1/deletions/{id}` returns that record.

Every step can safely run twice, so a crash resumes the purge instead of restarting it. Processing writes re-check the document's status in the same transaction, and the job sweeps once more after the longest processing time, so a write racing the delete is caught.

| Where a document lives | How it goes |
| --- | --- |
| Search index | Through the outbox (7.6), coalesced per document. turbopuffer applies a delete by filter before the other writes in the same request, so a stale upsert sent with the delete would bring the document back |
| Postgres | Batched deletes. A large purge rebuilds the HNSW index with `REINDEX INDEX CONCURRENTLY` before vacuum, and `kb_chunks` and `kb_vectors` get a tighter autovacuum setting |
| R2 and S3 | No bucket lock on file prefixes except under a documented legal hold, and no versioning on the S3 prefix, so a delete is final |
| Backups | Never edited. WAL-G keeps 30 days: `wal-g delete retain` runs on a schedule with `--confirm`, a backup is kept longer only under a documented legal hold, and any backup older than 30 days raises an alert. The second provider's copy expires on the same window |
| Events, webhooks, jobs, audit | IDs only, never content or file names; each expires on its own retention |
| Vendors | Embedding providers under their terms (OpenAI keeps abuse-monitoring logs up to 30 days); Azure, if it is ever used, deletes after 24 hours; turbopuffer's physical erasure time is fixed in its DPA |
| Call transcripts that quoted it | Not cascaded; they follow their own retention (12) |

- **Restores.** A point-in-time restore rewinds the `deletions` table too, so it would bring deleted documents back. Every deletion record is therefore also written, IDs only, as an append-only object in a separate deletion-log bucket, copied to the second provider with the backups from phase 3. After any restore, and before traffic resumes, the runbook pauses the outbox and webhook delivery, replays every deletion logged after the restore point, runs the reconciler, and only then reopens.
- **Orphans.** R2 has no inventory, so the daily drift job (7.6) lists each organization's file prefix in both stores, compares it with `kb_docs` and `uploads`, and deletes and logs any object older than the longest processing time plus the staging window. The 24-hour cleanup also covers uploads finished but never attached, with an R2 lifecycle rule on the staging prefix as the backstop.
- **Organization purge.** When a deleted organization's retention period ends (6.4), the same machinery drops its index spaces, deletes its prefixes in a loop (not lifecycle rules, which R2 caps at 1,000 a bucket), deletes its rows in batches, rebuilds the HNSW index and issues a deletion certificate listing each store and its counts.
- **The privacy notice** says what is true: agents stop using a deleted document immediately, active systems are purged within 24 hours, encrypted backups used only for disaster recovery expire within 30 days, and any restore re-applies deletions before service resumes. That follows the Privacy Commissioner of Canada's expectation that disposal reach "all associated copies and backup files" and Quebec's destruction rules, and it re-applies erasures after a restore, as European regulators now expect.

---

## 8. Data model

Every organization table has `org_id` (the kit's organization ID), forced row-level security and timestamps. An `orgs` row is created when the operator enables Voice for a kit organization.

**The `kb_` prefix.** Knowledge base tables are named with the short prefix `kb_`, which stands for knowledge base: `kb_docs`, `kb_chunks`, `kb_vectors`, `kb_index_state` and `kb_index_outbox`. The prefix is for database tables only. The API paths (`/v1/knowledge/…`), the `voice.knowledge.manage` permission, the `searchKnowledge` tool and the `knowledge_document` upload kind keep the full word, because people and integrations read those.

| Table | Key columns |
| --- | --- |
| `orgs` | name, timezone, locale, outbound_enabled_at, outbound_terms_version, outbound_route_order, auto_callback (default on), backup_number, safety_net_mode (forward, voicemail or message; default voicemail when there is no backup number), retention settings. The plan lives in `billing_accounts` |
| `agents` | voice per engine, languages, greeting, extra instructions, transfer targets |
| `phone_numbers` | e164, carrier, carrier_number_id, trunk_id, verified_caller_id_on |
| `trunks` | carrier, carrier_trunk_id, origination list, termination_uri, credential_id |
| `credentials` | vendor, public fields, secret ciphertext, wrapped data key, webhook secret, route_token, status, version |
| `org_facts` | kind (hours, closure, service, faq), payload |
| `kb_docs` | upload_id, title, type, file prefix, status (queued, processing, ready, failed, deleting), stage (extracting, chunking, embedding, indexing), progress, attempts, error (code, message, retryable), warnings, page, OCR page and chunk counts. After a purge, a tombstone that keeps IDs only (7.7) |
| `kb_chunks` | doc_id (foreign key on `(org_id, doc_id)`), text, `tsvector`, token count, language, page, source (text layer or OCR). With `kb_docs`, the system of record for every search index (7.6) |
| `kb_vectors` | chunk_id, embedding model fingerprint, `vector(1024)`; one partial HNSW index per active fingerprint |
| `kb_index_state` | org_id, adapter, generation, fingerprint, status (building, active, retired), chunk count, verified_at |
| `kb_index_outbox` | org_id, generation, operation (upsert, remove, drop space), chunk or document ID, created_at, applied_at |
| `contacts` | e164, name, email, timezone, locale, blocked_at |
| `staff`, `appointments`, `availability_rules`, `messages` | |
| `calls` | direction, from, to, engine, engine_call_id, carrier, carrier_call_id, route, credential_id, task_id, status, outcome, answered_at, ended_at, billed_seconds, recording_key, summary |
| `call_attempt_legs` | call_id, route, failure_class, detail |
| `call_turns` | call_id, seq, speaker, text, at_ms (unique per call and seq) |
| `call_state` | call_id, holder, epoch, lease_until, state |
| `call_commands` | call_id, kind, payload, status |
| `call_tasks` | purpose, goal, subject_ref, window, attempts, next_attempt_at, status, last_reason, campaign_id |
| `campaigns` | purpose, consent_basis, selling, pacing, source |
| `consents` | e164, channel, purpose, status, source_kind, source_ref, wording, at (append-only) |
| `do_not_call` | e164_hmac (HMAC-SHA-256 with a secret key, because a plain hash of a phone number can be reversed by trying every number), source, at, expires_at (no link to contacts) |
| `dncl_scrubs` | e164_hmac, checked_at, result |
| `usage` | kind (voice_in_seconds, voice_out_seconds, transfers, sms, amd), quantity, call_id, vendor, paid_by |
| `billing_accounts`, `billing_periods` | Plan state and each cycle's allowance and counters; used from phase 1 for managed plans. The rest of billing's tables are in 14.7 |
| `vendor_bindings`, `vendor_health` | Failover. Health is keyed by adapter and account, and includes probe results |
| `qr.codes`, `qr.scan_days`, `qr.org_settings` | QR codes: [22.4](#224-data) |
| `events` | id (bigserial), xid (`xid8`, the writing transaction), org_id, type, payload, at. Feeds the live events stream and outgoing webhooks; read only below the safe horizon (10.9); kept 24 hours for replay |
| `uploads` | org_id, kind (knowledge_document, greeting), staging key, final key, declared and checked type, size, status (pending, ready, rejected, attached), expires_at |
| `deletions` | subject (knowledge_document, org), subject_id, actor, requested_at, status (running, verified, failed), each store's counts and verification time. IDs only, never titles or file names; every row is also written to the deletion log outside the database (7.7) |
| pg-boss's tables (own schema), `webhook_endpoints`, `webhook_deliveries` (each holds its own payload copy, retried for 72 hours), `safety_net_voicemails`, `audit_log` | `audit_log` records every write through `/v1` and every `/v1/ops` call, with the kit user and the token's source credential. People, memberships, roles and API keys are kit tables, not Voice tables |

---

## 9. Call flows

### 9.1 Inbound call

```mermaid
sequenceDiagram
  participant C as Twilio trunk
  participant O as GPT-Live
  participant F as Fallback engine
  participant E as edge
  participant D as Postgres
  participant R as runner
  C->>O: 1 SIP INVITE (TLS), audio SRTP
  alt OpenAI answers
    O->>E: 2 live.transport.incoming
    E->>D: 3 credential, checks, call row, token
    E->>O: 4 accept (instructions, greeting, voice, tools)
    E->>D: 5 attach job + NOTIFY
    R->>O: 6 lease; sideband
    O->>E: 7 tool calls (or delegation events to R)
  else OpenAI fails and a fallback engine is Ready
    C->>F: 1b INVITE to the next origination address
    F->>E: 2b call-start webhook
    E-->>F: 3b plan: instructions, first message, voice, HTTPS tools
    R->>F: 4b follow call events
  end
  R->>D: 8 turns, usage, outcome; jobs: summary, recording
```

- **Greeting.** Every inbound call starts with the platform's fixed notice (IN-1), in the language the agent starts in, before the organization's own text or recording. On GPT-Live, the greeting command goes in the accept's `input`. The runner sends it again after 4 s of silence, up to 3 times, because GPT-Live doesn't always follow it the first time. An organization with a recorded greeting has it played with `session.output_audio.fixture.play`. On Ultravox and ElevenLabs, the first message is set in the plan.
- **Transfer.** A tool writes a command. Once the AI has finished speaking, the runner sends `…/refer` (or uses the engine's own transfer). If the transfer fails, the agent offers to take a message.
- **Call-backs.** Call setup adds one line to the instructions about recent outbound calls and open tasks for the caller (OUT-5).
- **Safety net (IN-10).** When every origination address fails, Twilio requests the trunk's disaster recovery URL *(verify)*: a Twilio Function hosted at Twilio. It looks the dialled number up in a small map that Voice keeps in Twilio (Sync or the Function's environment) and either forwards the call to the organization's backup number with the original caller ID, or plays a short message in the organization's language and records a voicemail. A job imports the recordings into Voice as `messages` once Voice is back, and staff play one from its message (10.4). The map holds only numbers, modes and languages, and is pushed whenever an organization changes them. On Telnyx, the same behaviour uses per-number call forwarding on failure *(verify)*.

### 9.2 Outbound call

```mermaid
sequenceDiagram
  participant A as API, schedule or auto-callback
  participant D as Postgres
  participant L as dialer
  participant RA as Out-A
  participant RB as Out-B
  participant P as Callee
  participant RN as runner
  A->>D: call_task
  L->>D: claim; mayCall → allow; reserve minutes; call row; leg 1
  L->>RA: place(plan)
  alt failed before ringing
    RA-->>L: failed {pre_ring}
    L->>RB: place(plan), leg 2
    RB->>P: rings; AMD on answer
  else rings
    RA->>P: rings
  end
  P-->>RN: answered → opening → conversation
  RN->>D: outcome, usage, task status
```

**Failover rules.**

| What happened | Try the next route? |
| --- | --- |
| Creation refused, 5xx, timeout, auth error | Yes |
| No ringing or SIP progress within 10 s | Yes, after hanging up the first leg |
| It rang, then no answer or busy | No: the retry policy reschedules it |
| Answered, or dropped after answer | No automatic redial |

**Out-B bridge.**

1. The dialer calls the carrier's dial API with answering-machine detection, `Timeout=30` and a status callback.
2. On "human", the carrier sends the call to the engine's SIP address with the `X-DR-Task` header.
3. Call setup recognises the task and accepts with the outbound plan.
4. On "machine", the carrier plays the voicemail recording and never reaches the engine.

**Opening.** The opening is fixed: "Hello, this is the automated assistant for {organization}. This call is recorded. Am I speaking with {first name}?"

- On Out-A with GPT-Live, it's a recorded clip played once our voice detection hears the callee stop, or after 1.5 s of silence.
- On Ultravox and ElevenLabs, it's the first message.
- On Out-B, it plays after the carrier's detection says "human".

### 9.3 Deploys and crashes

- **What starts a deploy:** every merge to `main` deploys to staging on its own. Production gets a build only when a person, Yuri or whoever is on call, promotes one that passed its checks on staging, in one step. An agent's merge can break staging but never reach a caller. The gates to production in 20.4 still apply to each release.
- **Deploys:** rolling. If phase 0 confirms the sideband can be re-attached from another copy, runners hand their calls over that way *(verify)*. If not, the plan is **drain**: a deploying runner stops taking leases, new calls go to the new copies, and the old copy stays up until its last call ends, at most the plan's call limit, using Railway's deployment overlap and draining settings *(verify the maximum)*. Edge copies are stateless and deploy as usual.
- **Crashes:** a crashed runner's leases lapse after 10 s, and a sweeper on every copy takes them over.
- **During a gap:** calls keep talking at the engine, because the audio never passes through us. With Responses delegation the tools keep working too, because the engine calls the stateless tool server directly.

---

## 10. API surfaces

### 10.1 Webhooks we receive

| Path | From | Purpose |
| --- | --- | --- |
| `POST /hooks/openai/{routeToken}` | OpenAI | `live.transport.incoming` for inbound calls and Out-B bridges |
| `POST /hooks/twilio/{routeToken}/{kind}` | Twilio | `sms`, `call-status`, `amd` |
| `POST /hooks/ultravox/{routeToken}` | Ultravox | Incoming-call plan, call events |
| `POST /hooks/elevenlabs/{routeToken}/{kind}` | ElevenLabs | Conversation initiation, post-call transcript and audio |
| `POST /hooks/telnyx/{routeToken}/{kind}` | Telnyx | `sms`, Call Control events, `amd` |

The `routeToken` names the credential, so each signature is checked with that credential's secret. Every handler is idempotent on the provider's event ID.

### 10.2 Provider calls we make

| Vendor | Calls |
| --- | --- |
| OpenAI | `POST /v1/live/sessions/{id}/accept`, `/reject`, `/hangup`, `/refer`; `POST /v1/live/sessions` (Out-A); `wss://…/attach` (sideband); `GET …/content` (recording) |
| Twilio | Trunking (origination, termination, credential lists, geo permissions, disaster recovery URL); numbers; messages; Calls with AMD (Out-B); verified caller IDs; Trust Hub (SHAKEN and CNAM); Functions and Sync (safety net) |
| Ultravox | Create call (incoming and outgoing SIP), end call, send message, messages and recording |
| ElevenLabs | Agent and webhook setup; outbound SIP call; conversation data |
| Telnyx | Connections, outbound voice profiles, numbers, messaging, Call Control with AMD, verified numbers |
| Supporting | Email, LLM jobs, embeddings and storage, two adapters each; the search index, three adapters (7.6) |

The GPT-Live session for Responses delegation:

```jsonc
{
  "type": "live", "model": "gpt-live-1.1",
  "instructions": "<agent rules + facts + (outbound) purpose and identity-first rule>",
  "input": [{ "role": "developer", "content": [{ "type": "input_text", "text": "Start the conversation now: say exactly \"…\"" }] }],
  "audio": { "output": { "voice": "marin" } },
  "store": false,
  "delegation": { "type": "responses", "responses": {
    "model": "gpt-6-luna",
    "tools": [{ "type": "mcp", "server_label": "devresponse", "server_url": "https://<edge>/mcp",
                "authorization": "<call token>", "allowed_tools": ["…"], "require_approval": "never" }] } }
}
```

`store` is `false`: we keep our own transcript and recording, so OpenAI keeps no copy of the conversation *(verify that the recording download and the sideband work with it)*. With client delegation, the session carries `delegation: { type: "client" }`, and the runner answers each `session.delegation.created` with `session.commentary.append`.

**The GPT-Live sideband:**

| Direction | Message | Use |
| --- | --- | --- |
| In | `session.started`, `session.usage.updated`, `session.closed` | Clock, minute top-ups, end |
| In | `session.input_transcript.delta`, `session.output_transcript.delta` | Transcript; goodbye detection |
| In | `session.input_audio.append`, `session.output_audio.delta` | Speech, silence and beep detection |
| In | `transport.ringing`, `transport.answered`, `transport.failed` | Outbound progress; transfer outcome |
| In | `transport.dtmf.received` | Keypad PIN |
| In | `session.delegation.created` | Client delegation only |
| Out | `session.instructions.append` | Greeting nudge, limit warning, wrap-up, PIN outcome |
| Out | `session.output_audio.fixture.play` | Recorded greeting, outbound opening |
| Out | `session.commentary.append` | Client delegation only |

### 10.3 Tools

Tools are served at `POST /mcp` and `POST /tools/{name}`, with `Authorization: Bearer <call token>`, one transaction per tool as the organization. With client delegation, the runner calls the same functions directly.

| Tool | Input | Output | Inbound | Outbound |
| --- | --- | --- | --- | --- |
| `getOrgHours` | — | weekly hours, open now, closures | ✔ | ✔ |
| `getServices` | — | services | ✔ | ✔ |
| `searchKnowledge` | `query` | ≤ 380 tokens of passages | ✔ | ✔ |
| `takeMessage` | `name?`, `callback_number?`, `body`, `urgent?` | id | ✔ | ✔ |
| `findOpenings` | `service`, `date_from`, `date_to?`, `staff?` | ≤ 6 slots | ✔ | reschedule tasks |
| `bookAppointment` | `service`, `slot`, `name`, `mode: book\|request`, `phone?` | id | ✔ | ✘ |
| `findMyAppointment` | — or `name`, `date` | masked list | ✔ | the call's subject only |
| `verifyCaller` | `method: pin\|text_code\|confirm_subject`, `value?` | verified | ✔ | ✔ |
| `changeAppointment` | `appointment_id`, `action: cancel\|reschedule\|confirm`, `slot?`, `mode` | result | after verification | the call's subject only |
| `recordPreference` | `channel`, `purpose`, `status` | consent id | ✔ | ✔ |
| `noteUnansweredQuestion` | `question` | ok | ✔ | ✔ |
| `transferCall` | `target` | queued | ✔ | if allowed |
| `endCall` | `reason` | queued | ✔ | ✔ |
| `setTaskOutcome` | `outcome`, `note?` | ok | ✘ | ✔ |

When the caller asks to be called back, `takeMessage` with a callback request creates a callback task, which runs on its own when auto-callback is on (OUT-8). Until outbound is released (release 2), every callback task is held for the staff.

`bookAppointment` takes `phone` only when the caller's number is withheld: the agent asks for a number, reads it back and books under it. `recordPreference` stays refused on such a call, because nothing shows the number is the caller's, so the booking gets no reminder consent.

### 10.4 Public REST API (`/v1`, version 1)

Every UI, the CLI and every integration use these endpoints and nothing else ([10.8](#108-api-only-interfaces)).

| Convention | Rule |
| --- | --- |
| Auth | Bearer tokens only: Ed25519 JWTs issued by DevResponse Kit for the Voice audience (`devresponse-voice`), at most 15 minutes long, verified against the kit's JWKS. The Voice UI exchanges the user's kit session for one; integrations and the CLI exchange a kit API key or OAuth client. Both pass the same checks on the same endpoints |
| Scopes | The token's `org` claim fixes the organization and its `scope` claim carries `voice.*` permissions from the kit's roles. `/v1/ops` needs `voice.ops.read` or `voice.ops.manage`. Only kit super admins hold them, and people a super admin names one by one inside DevResponse's own organization; no role gets them automatically, and Voice refuses a token that carries either for any other organization |
| Rate limits | Per token source (session or credential), with `RateLimit` headers |
| Versioning | This design is API version 1. Additive changes only within `/v1`; a breaking change means `/v2`. Voice's `/v1` is its own version, separate from the kit's `/api/v1` |
| Format | JSON. Voice's own resources use prefixed IDs (`con_`, `msg_`, `task_`…); organizations and kit users use the kit's IDs unchanged |
| Paging | Cursor-based |
| Idempotency | `Idempotency-Key` on every POST |
| Errors | RFC 9457 problem+json |
| Concurrency | ETag and If-Match |
| Files | The API never sends a stored file's bytes. A route that serves one (a call's or a voicemail's recording, a knowledge document's original) redirects to a signed URL for that one object, valid 5 minutes and served as an attachment. Asked with `Accept: application/json`, it answers the URL and its expiry instead (`{ url, expires_at }`), for a client that can't follow the redirect with its token, such as the Voice UI's audio player. Neither answer may be cached (Dec 10, 2026) |
| Schema | OpenAPI 3.1 generated from the Hono routes' Zod schemas, published at `/v1/openapi.json` |

| Resource | Endpoints |
| --- | --- |
| Me | `GET /v1/me` (the kit user, organization and `voice.*` permissions in the token) |
| Organization | `GET/PATCH /v1/org`: outbound window, caps, voicemail, route order, auto-callback, backup number and safety-net mode, retention |
| Agents | `GET/POST /v1/agents`; `GET/PATCH/DELETE /v1/agents/{id}`: voice per engine, languages, greeting (text, or a recording by `upload_id`), instructions, transfer targets |
| Facts | `/v1/hours`, `/v1/closures`, `/v1/services`, `/v1/faqs` |
| Staff and availability | `GET/POST /v1/staff`; `GET/PATCH/DELETE /v1/staff/{id}`: the people appointments are booked with. Removing one removes their availability and leaves their appointments with nobody named. `GET/POST /v1/availability-rules`; `GET/PATCH/DELETE /v1/availability-rules/{id}`: the weekly windows `findOpenings` offers slots from (IN-3), each for one staff member or for anyone, for one service or for every service, with optional first and last dates and a slot length. Both need the same permission as the facts |
| Uploads | `POST /v1/uploads` (kind, file name, content type, size) → a signed `PUT` URL valid 10 minutes and an `upload_id`; `POST /v1/uploads/{id}/complete` checks the real size and first bytes, moves the file to a key no signed URL can write, and marks it ready (10.9) |
| Knowledge | `POST /v1/knowledge/documents` (from an `upload_id`; queues processing); `GET /v1/knowledge/documents` (filter by status, with counts per status); `GET /v1/knowledge/documents/{id}` (status, stage, progress, error, warnings, counts); `GET …/{id}/text` (the extracted text the agent reads, as plain text); `GET …/{id}/file` (redirects to a signed URL valid 5 minutes, as an attachment); `POST …/{id}/reprocess` (after a retryable failure); `DELETE …/{id}` (202 with a `deletion_id`; 7.7); `POST /v1/knowledge/search` |
| Deletions | `GET /v1/deletions/{id}` (the deletion's evidence: each store's counts and verification times) |
| Live events | `GET /v1/events/stream` (server-sent events for the caller's organization; see [10.9](#109-ui-layer)) |
| Numbers | `GET /v1/numbers` (the organization's own numbers, each with the agent that answers it); `GET /v1/numbers/available`; `POST /v1/numbers`; `DELETE /v1/numbers/{id}` |
| Credentials | `GET /v1/credentials`; `PUT /v1/credentials/openai`; `PUT /v1/credentials/twilio`; `POST /v1/credentials/{vendor}/verify`; `DELETE /v1/credentials/{vendor}` (back to the default) |
| Contacts | CRUD; `POST …/block`, `…/unblock`; `PUT/DELETE /v1/contacts/{id}/pin`: the keypad PIN a caller proves who they are with (IN-5), written and never shown; setting one also lifts the lock that wrong entries put on it. Before production, a step that erases a person (12): until then, deleting a contact that has a call task or an appointment answers 409 |
| Consents | `GET /v1/contacts/{id}/consents`; `POST /v1/consents` |
| Do-not-call | `GET/POST/DELETE /v1/do-not-call` |
| Calls | `GET /v1/calls?direction=&outcome=&engine=&carrier=`; `GET /v1/calls/{id}` (with turns and legs); `GET /v1/calls/{id}/recording` (redirects to a signed URL valid 5 minutes); archive; delete |
| Call tasks | `POST/GET /v1/call-tasks`; `GET /v1/call-tasks/{id}`; `POST …/cancel`. Reading them needs `voice.calls.read`, `voice.calls.manage` or `voice.outbound.manage`, so the staff who read messages see the callbacks held for them; creating and cancelling need `voice.outbound.manage` (Dec 9, 2026) |
| Campaigns | `POST/GET /v1/campaigns`; `POST …/contacts` (with `consent_source`); `POST …/start\|pause\|cancel`; `GET …/results` |
| Appointments | CRUD; `reminder_call: true`; `GET /v1/appointments/{id}` also lists the changes callers asked for that wait for the staff (`change_requests`) |
| Messages | List; update status; `GET /v1/messages/{id}/recording` (a safety-net voicemail's recording: redirects to a signed URL valid 5 minutes) |
| Dashboard | `GET /v1/dashboard?days=` (1 to 90, default 7): totals of calls, chats, texts, emails, inbox conversations that need action, appointments, messages, contacts, agents and setup in the organization's time zone, with the same span before for comparison, counted once so the screen, the API and the MCP tool agree (NF-21). Each section needs the permission of what it counts, and is null without it |
| Usage | `GET /v1/usage?period=` (per vendor and payer) |
| Billing | `/v1/billing/*` and `/v1/ops/billing/*` ([14.6](#146-billing-api)) |
| Webhooks | CRUD; delivery log and replay (API keys are issued in the kit) |
| Audit | `GET /v1/audit` (the organization's own entries) |
| QR codes | `/v1/qr/*` ([22.3](#223-admin-api)) |

Operator endpoints (`/v1/ops`), used by the Voice UI's operator screens and `drv ops`:

| Resource | Endpoints |
| --- | --- |
| Organizations | `GET /v1/ops/orgs`; `PUT /v1/ops/orgs/{kit org id}` (enable Voice for a kit organization); `GET/PATCH /v1/ops/orgs/{id}` (allowances, outbound on or off; plans through `/v1/ops/billing`); `POST …/suspend\|resume` |
| Act as an organization | Header `DR-Act-As: <org id>` on any `/v1` call, for tokens with `voice.ops.manage` (read-only with `voice.ops.read`); every use audited. Staff acting for an organization see everything outbound but only stop or restrict calling: they may cancel a call task, pause or cancel a campaign, add a do-not-call entry, and add, correct or block a contact, where setting or removing its keypad PIN counts as a correction. They never start calls or campaigns, record consent, remove a do-not-call entry, unblock or delete a contact, turn on a reminder call or change the outbound settings, because every call starts from the organization's own action. Webhooks are view-only |
| Vendors | `GET /v1/ops/vendors` (bindings, levels, health, breakers); `POST /v1/ops/vendors/{dependency}/failover\|switch-back\|prepare` |
| Search index | `GET /v1/ops/search-index` (active adapter, each organization's generation and counts, outbox lag); `POST /v1/ops/search-index/orgs/{id}/resync` |
| Routes and drills | `POST /v1/ops/routes/{route}/test`; `POST /v1/ops/drills/{scenario}`; `GET /v1/ops/drills/{id}` |
| Credentials | `GET /v1/ops/credentials?status=invalid` (status only, never secrets); `POST …/{id}/recheck` |
| Usage and costs | `GET /v1/ops/usage?period=&org=&vendor=&paid_by=` |
| Jobs | `GET /v1/ops/jobs?status=failed`; `POST /v1/ops/jobs/{id}/retry\|cancel` |
| Calls | `GET /v1/ops/calls?org=&status=&route=` (live and recent); `POST /v1/ops/calls/{id}/hangup` |
| Do-not-call and DNCL | `GET /v1/ops/dncl/scrubs`; `POST /v1/ops/dncl/refresh` |
| Audit | `GET /v1/ops/audit?actor=&org=` |
| Health | `GET /v1/ops/health` (copies, leases, queue depth, versions); `GET /v1/ops/probes` (synthetic call results per engine and carrier); `GET /v1/ops/slos` (SLOs and error budget) |
| Live events | `GET /v1/ops/events/stream` (all organizations' call events plus `vendor.*`, `job.dead` and `credential.invalid`) |

Creating a call task:

```http
POST /v1/call-tasks
Idempotency-Key: 6f1c…
{
  "contact_id": "con_8h2…",
  "purpose": "callback",
  "goal": "Answer the caller's question about Saturday hours.",
  "subject": { "kind": "message", "id": "msg_31x…" },
  "not_before": "2026-12-03T14:00:00Z",
  "not_after": "2026-12-05T23:00:00Z"
}
→ 201 { "id": "task_2k9…", "status": "scheduled", "next_attempt_at": "2026-12-03T14:00:00Z" }
→ 422 { "type": ".../not-callable", "reason": "do_not_call" }
```

**Staff emails.** After each call that leaves a message, books, moves or cancels an appointment, or asks for a change that waits for the staff, and for each voicemail the safety net records, the organization's members who may read calls and messages get a short email. The kit lists them (10.9). The email says something is waiting and links to it, marked urgent when the caller said so: a message opens on the messages screen, and a booking or a change opens its call. It carries none of the caller's details or words, which stay in Voice under its retention and deletion rules. When the list is empty, the operator is alerted instead.

### 10.5 Outgoing webhook events

Signed with Standard Webhooks headers, retried with backoff for 72 hours. Each delivery keeps its own copy of the payload in `webhook_deliveries`, so retries don't depend on the 24-hour `events` table. A delivery's `webhook-id` is the event's `id`, the same ID the stream sends, so receivers remove duplicates the same way on both. A retried delivery can arrive after a later one, so receivers ignore an event older than the last one they applied to the same object, or re-read the object.

| Event |
| --- |
| `call.started`, `call.ended`, `call.transfer_failed` |
| `message.created` |
| `appointment.created`, `appointment.changed`, `appointment.cancelled`, `appointment.change_requested` |
| `call_task.skipped`, `call_task.completed` |
| `campaign.completed` |
| `knowledge_document.ready`, `knowledge_document.failed`, `knowledge_document.deleted` |
| `consent.changed` |
| `credential.invalid` |
| `vendor.failover`, `vendor.switched_back`, `job.dead` (operator) |

### 10.6 Internal interfaces

```ts
export function adapterFor<K extends Dependency>(dependency: K, orgId?: string): AdapterOf<K>; // binding + credential
export function withFailover<T>(dependency: Dependency, fn: (a: Adapter) => Promise<T>): Promise<T>;
export function credentialFor(orgId: string, vendor: Vendor): Promise<Credential>;          // own key, else env default

export interface VoiceEngine {
  readonly id: 'gpt-live' | 'ultravox' | 'elevenlabs';
  readonly can: { outboundSip: boolean; fixtures: boolean; keypadEvents: boolean; sideband: boolean; clientDelegation: boolean };
  parseIncoming(hook: VerifiedHook): IncomingCall | null;
  answer(call: IncomingCall, plan: SessionPlan): Promise<AnswerResult>;
  reject(call: IncomingCall, sipStatus: 404 | 503 | 603): Promise<void>;
  placeCall?(input: { to: string; from: string; trunk: TerminationRef; plan: SessionPlan }): Promise<{ engineCallId: string }>;
  follow(engineCallId: string, onEvent: (e: VoiceEvent) => void): Promise<LiveSession>;
  hangUp(engineCallId: string): Promise<void>;
  transfer(engineCallId: string, telUri: string): Promise<void>;
  recording(engineCallId: string): Promise<ReadableStream | null>;
  prepare?(credential: Credential): Promise<void>;
}

export interface Carrier {
  readonly id: 'twilio' | 'telnyx';
  ensureTrunk(t: { name: string; origination: Array<{ uri: string; priority: number }>; termination?: { credentialRef: string; geo: Array<'CA' | 'US'> } }): Promise<TrunkRef>;
  searchNumbers(q: { country: 'CA' | 'US'; areaCode?: string }): Promise<string[]>;
  buyNumber(e164: string, trunk: TrunkRef, smsUrl: string): Promise<{ numberId: string }>;
  releaseNumber(numberId: string): Promise<void>;
  verifyCallerId(e164: string): Promise<'verified' | 'pending' | 'unsupported'>;
  sendText(m: { from: string; to: string; body: string }): Promise<{ id: string }>;
  dialAndBridge(input: { to: string; from: string; sipUri: string; headers: Record<string, string>; amd: true; statusUrl: string; voicemailAudioUrl: string }): Promise<{ carrierCallId: string }>;
  verifyWebhook(req: RawRequest, routeToken: string): boolean;
}

export interface OutboundRoute {
  readonly id: string;                         // 'A-oa-tw', 'B-tw-oa', …
  readonly method: 'engine-dials' | 'carrier-dials';
  readonly engine: VoiceEngine['id'];
  readonly carrier: Carrier['id'];
  place(task: DialTask, plan: SessionPlan): Promise<PlaceResult>;
}
export type PlaceResult =
  | { ok: true; legId: string; engineCallId?: string; carrierCallId?: string }
  | { ok: false; failureClass: 'pre_ring' | 'config' | 'auth' | 'rate_limited'; detail: string };

export type VoiceEvent = { id: string; at: number } & (
  | { type: 'started' } | { type: 'ringing' } | { type: 'answered'; machine?: boolean }
  | { type: 'failed'; phase: 'pre_ring' | 'ringing' | 'after_answer'; code?: string }
  | { type: 'said'; who: 'caller' | 'agent'; text: string; final: boolean }
  | { type: 'audio-level'; who: 'caller' | 'agent'; rms: number; tone1k?: boolean }
  | { type: 'key'; key: string }
  | { type: 'question'; delegationId: string }            // client delegation
  | { type: 'usage'; billedSeconds: number }
  | { type: 'ended'; reason: string });

export interface Embedder { id: string; fingerprint: string; embed(texts: string[]): Promise<number[][]> }
export interface TextModel { id: string; complete(req: TextRequest): Promise<string> }
export interface Mailer { id: string; send(m: Mail): Promise<void> }
export interface BlobStore {                                     // R2, S3
  readonly id: 'r2' | 's3';
  put(key: string, body: ReadableStream): Promise<void>;
  get(key: string, maxBytes?: number): Promise<ReadableStream | null>;
  head(key: string): Promise<{ size: number; contentType: string } | null>;
  copy(from: string, to: string, meta: { contentType: string; disposition: 'attachment' }): Promise<void>;  // 10.9, step 4
  deletePrefix(prefix: string): Promise<{ deleted: number; failedKeys: string[] }>;                        // reads per-key errors (7.7)
  list(prefix: string): AsyncIterable<{ key: string; size: number; at: Date }>;                            // the reconciler
  signPut(key: string, contentType: string, ttlSeconds: number): Promise<string>;                          // signs the content type
  signGet(key: string, ttlSeconds: number): Promise<string>;                                               // served as an attachment
}

export interface SearchIndex {                                   // 7.6
  readonly id: 'postgres' | 'turbopuffer' | 'kosha';
  readonly can: { hybrid: boolean; warm: boolean; rerank: boolean };
  ensureSpace(space: IndexSpace): Promise<void>;
  upsert(space: IndexSpace, chunks: IndexedChunk[]): Promise<void>;                  // idempotent by chunk ID
  remove(space: IndexSpace, by: { chunkIds: string[] } | { docId: string }): Promise<void>;
  dropSpace(space: IndexSpace): Promise<void>;                                        // organization purge, retired generation
  search(space: IndexSpace, q: IndexQuery): Promise<IndexHit[]>;                     // IDs and scores; text is read from Postgres
  count(space: IndexSpace): Promise<number>;                                          // drift checks
  warm?(space: IndexSpace): Promise<void>;
}
export type IndexSpace = { orgId: string; generation: number; fingerprint: string };  // fingerprint: the embedding model
export type IndexedChunk = { id: string; docId: string; text: string; vector: number[]; lang: string; kind: 'document' | 'faq' | 'service' };
export type IndexQuery = { text: string; vector?: number[]; mode: 'hybrid' | 'keyword'; topK: number; docIds?: string[]; lang?: string; timeoutMs: number };
export type IndexHit = { chunkId: string; score: number; matchedBy: Array<'keyword' | 'vector'> };

export interface DocumentExtractor {                             // 7.7; 'local' runs in the parser service
  readonly id: 'local' | 'azure_di';
  extract(file: { bytes: Uint8Array; type: 'pdf' | 'docx' | 'txt' | 'md'; langs: Array<'en' | 'fr'> }, limits: ParseLimits): Promise<Extraction>;
  ocr(file: { bytes: Uint8Array; pages: number[]; langs: Array<'en' | 'fr'> }, limits: ParseLimits): Promise<Extraction>;  // pages flagged by extract
}
export type ParseLimits = { timeoutMs: number; memoryMb: number; maxPages: number; maxChars: number; maxImagePixels: number };
export type Extraction =
  | { ok: true; pages: Array<{ n: number; text: string; source: 'text' | 'ocr'; confidence?: number; needsOcr?: boolean }>; warnings: string[] }
  | { ok: false; code: DocErrorCode; retryable: boolean };
export type DocErrorCode =                                        // 7.7; clients treat the list as open
  | 'unsupported_file_type' | 'file_too_large' | 'empty_file' | 'encrypted_file' | 'corrupt_file' | 'parse_limit_exceeded'
  | 'no_extractable_text' | 'content_too_large' | 'malware_detected' | 'ocr_failed' | 'embedding_unavailable'
  | 'search_index_sync_failed' | 'processing_timeout' | 'internal_error';
```

### 10.7 CLI

`drv` is a thin client of `/v1` and `/v1/ops`, built on the same generated API client. It signs in with a kit API key, exchanged for a Voice token:

| Commands | Does |
| --- | --- |
| `drv calls`, `drv tasks`, `drv contacts`, `drv numbers`, `drv knowledge` | Everyday work |
| `drv ops vendors` | Shows bindings, health and breakers |
| `drv ops prepare\|failover\|switch-back <dependency>` | Readies, switches to or switches back from a fallback |
| `drv ops route test <route> --to <phone>` | Places a test call on one route |
| `drv ops drill <scenario>` | Runs a failover drill |
| `drv ops orgs`, `drv ops jobs`, `drv ops usage` | Operator views |

### 10.8 API-only interfaces

The backend is Bun + Hono and exposes HTTP only. All present and future UIs, including the Voice UI and the CLI, are API clients.

**The rule**

- A UI talks to the backend only over HTTPS `/v1` or `/v1/ops`, with a bearer token. It never touches Postgres, vendor APIs or internal functions. Its only contact with object storage is a single file through a signed URL that the API issued for it.
- There are no UI-only, internal or undocumented endpoints. Every route is declared through `@hono/zod-openapi` and appears in `/v1/openapi.json`.
- Rules (caps, consent, roles, validation) run behind the API. A UI may hide a button, but the API decides.
- Anything a UI can do, a scoped API key can do through the same endpoint. That keeps integrations and future UIs equal to ours.
- The edge serves no HTML but the chat panel's one page (21.3) and the short page of a QR code that leads nowhere (22.2). Only `/v1`, `/hooks`, `/mcp`, `/tools`, `/chat/v1` ([21.3](#213-public-chat-api)), `/q` ([22.2](#222-what-a-scan-does)) and `/healthz` are routed. Push to UIs goes through the API's own events stream, never a side channel.

**How it is enforced**

| Check | Where |
| --- | --- |
| The Voice UI runs in its own container with no credentials for Voice's database or storage; its only database access is the kit's `auth` schema | Build and deploy |
| Voice screens (`app/[locale]/(secure)/app/voice/**`) and the CLI may import only `@devresponse/voice-api-client` for Voice data. A lint rule fails the build on any Voice server, database or adapter import, and on any Kysely query from a Voice screen | CI |
| A startup check compares Hono's route list with the OpenAPI document and refuses to start on any undeclared route | Startup and CI |
| The OpenAPI document is generated in CI and diffed against the committed one. A breaking change inside `/v1` fails the build | CI |
| Every route has auth middleware with a declared scope. A test lists all routes and fails on any without one | CI |
| End-to-end UI tests run against the real API with network access limited to the API's origin | CI |

**Sign-in for the Voice UI.** People sign in on DevResponse Kit. The Voice UI shares the kit's session cookie (option C), so a signed-in user lands in Voice with no extra step. To call the API, the Voice UI's server exchanges that session at the kit's token endpoint for a 15-minute Voice token and hands it to the page, which keeps it in memory and repeats the exchange before expiry. The kit refuses the exchange for a session that a kit admin opened by impersonating the user, so nobody acts in Voice as a customer's employee unmarked; DevResponse staff who help a customer use `DR-Act-As`, which is audited and shown to the organization (10.4, 12). CORS on the Voice API allows only the Voice UI's origin.

**One UI, two areas.**

| Area | Users | Calls |
| --- | --- | --- |
| Organization screens | Kit users with `voice.*` permissions in their organization | `/v1` for their own organization |
| Operator screens | Kit super admins, and people a super admin named in DevResponse's own organization (`voice.ops.*`) | `/v1/ops`, and `/v1` with `DR-Act-As` when helping one organization |

### 10.9 UI layer

**Decision.** Every Voice screen, now and later, lives in one DevResponse Kit satellite built from `app-shared` (option C: the kit's shared session cookie and `auth` schema). It starts in phase 1 and is the default for all future Voice UI work. Voice data reaches it only through the Voice API.

**What the kit brings** (read from `devresponse/devresponsekit` @ `118d6b7` and `devresponse/devresponseapps` @ `6580f47`)

| | DevResponse Kit | The Voice UI gets |
| --- | --- | --- |
| Stack | Next.js 16.3, React 19.3, Better Auth 1.7, Kysely, Postgres, next-intl (8 locales), Tailwind 4 + shadcn/ui (56 components), TanStack Table, Zod 4; Node 24 | The same, unchanged |
| Identity | Email/password and Google, Microsoft and GitHub sign-in; sessions; password reset; ban and impersonation | Signed in already through the shared cookie |
| Tenancy | Organizations, memberships, roles, groups, permissions, invitations, sign-up policy per organization; super admin, org admin and user tiers | Voice organizations are kit organizations; Voice access comes from kit roles |
| Admin | Administrator console: users, roles, groups, permissions, organizations, memberships, enterprise apps, API keys, MCP agents, audit, email | User and organization admin stays in the kit; Voice operator screens live in the Voice UI |
| Machine API | `/api/v1` with API keys, Ed25519 JWTs, published JWKS, OAuth client credentials, `org` and `scope` claims | Voice verifies kit tokens; integrations use kit API keys |

```mermaid
flowchart LR
  user["Organization user<br/>or operator"]
  subgraph kit["DevResponse Kit (primary)"]
    signin["Sign-in · organizations · roles<br/>invitations · user admin"]
    token["/api/v1/auth/token<br/>session grant · Voice audience"]
    jwks["JWKS"]
    kdb[("Kit Postgres<br/>auth schema")]
  end
  subgraph sat["Voice UI (kit satellite, option C)"]
    pages["Voice screens<br/>calls · agents · knowledge · outbound<br/>credentials · operator"]
    apic["@devresponse/voice-api-client"]
  end
  subgraph voice["DevResponse Voice (Bun + Hono)"]
    rest["/v1 · /v1/ops"]
    sse["/v1/events/stream"]
    up["/v1/uploads"]
  end
  blob[("Object storage")]
  cli["drv CLI · integrations<br/>(kit API keys)"]
  user --> signin
  signin -->|"shared session cookie"| pages
  pages -.->|"reads session"| kdb
  pages -.->|"session → Voice token"| token
  pages --> apic --> rest & sse & up
  cli --> rest
  rest -.->|"verify"| jwks
  pages -.->|"signed PUT, one file"| blob
```

**Layers**

| Layer | Choice |
| --- | --- |
| App | One Next.js 16 satellite from `devresponseapps/app-shared`, synced to the kit's current head. Voice screens live under `app/[locale]/(secure)/app/voice/**`. Deployed as a Docker container on Railway (the kit's Dockerfile) under the kit's parent domain, in the same region as the kit's Neon database |
| Shared session (option C) | The satellite uses the kit's `BETTER_AUTH_SECRET`, `COOKIE_DOMAIN` and `auth` schema, so the kit's session is valid there. It never runs migrations; its database role reads the `auth` schema and writes only `session` (needed for rolling refresh) |
| Shell and components | The kit's application shell, sidebar, app switcher, theme, 8 languages (next-intl), shadcn/ui components and TanStack Table data grid |
| Permissions | `voice.*` keys in the kit's permission catalog: `voice.calls.read`, `voice.calls.manage`, `voice.agents.manage`, `voice.knowledge.manage`, `voice.outbound.manage`, `voice.credentials.manage`, `voice.billing.read`, `voice.billing.manage`, `voice.ops.read`, `voice.ops.manage`. Handling calls (marking messages, creating and changing appointments, archiving calls) has its own key, apart from configuring the agent; deleting a call or an appointment for good still needs reading calls and managing agents together. Reading calls also reads call tasks (Dec 9, 2026). The two operator keys go only to super admins and to people a super admin names (10.4). The shell shows Voice menus from them; the Voice API enforces them from the token |
| Contract | `@devresponse/voice-api-client`, generated from `/v1/openapi.json` with `openapi-typescript` + `openapi-fetch`. Mobile clients (Swift, Kotlin) are generated from the same document when needed. Hono's own RPC client is not used, because it ties UIs to the server's source |
| Data | Server Components call the Voice API for the first render. Client components use TanStack Query over the same client for caching, retries and optimistic edits guarded by ETags. Events from the stream invalidate the affected queries |
| Forms | The kit's form components; validated in the browser for speed, with the Voice API's problem+json field errors as the final word |
| Chatty screens | Fixed by adding API endpoints or `include=` expansions, never by a Voice backend inside the satellite |

**Kit changes the Voice UI needs (phase 1)**

| Change | Why | Size |
| --- | --- | --- |
| A Voice resource on the token endpoint (`resource=<voice>/v1` → audience `devresponse-voice`) | The allow-list holds only `/api/v1` and `/api/mcp` today. A separate audience means Voice tokens can't be replayed against the kit's own API, and the other way round | ~100 lines |
| A session grant on the token endpoint, for the kit's own first-party satellites. It refuses a session a kit admin opened by impersonating the user | The endpoint has only the API-key and client-credentials grants. The Voice UI needs to turn the user's kit session into a 15-minute Voice token carrying `org` and `voice.*` scopes. Staff who help a customer use the audited `DR-Act-As` instead (10.4) | ~200–300 lines |
| The ten `voice.*` permissions in `ADMIN_PERMISSION_CATALOG`, with translations. Only a super admin gives a person the two `voice.ops.*` keys, one person at a time, through a role in DevResponse's own organization that only a super admin can assign; the Platform Administrator role doesn't get them | Roles grant Voice access; tokens carry it. The operator keys reach every customer, so one mis-built role must not hand them out | ~100 lines |
| `GET /api/v1/organizations/{id}` (name, status, owners, billing managers and call readers) for a platform OAuth client | The kit's machine API has users but no organizations; Voice's organization sync (6.4) needs one, and Voice emails those people (7.5, 14.5, 10.4 "Staff emails") | ~150 lines |
| Register the Voice UI as an enterprise app, and set `COOKIE_DOMAIN` on the kit | The app switcher lists it, and the session cookie reaches it | Configuration |

**Accepted risk of option C.** One session cookie and one secret span the kit and every option C app, so an XSS or subdomain takeover in any of them can act as the user in all of them. Controls: only first-party apps under the cookie domain, the kit's per-request CSP nonces in the satellite, a lint ban on raw HTML in Voice screens, Voice tokens of 15 minutes at most, and every Voice permission checked by the API on each request.

**Live events stream (`GET /v1/events/stream`)**

| Aspect | Design |
| --- | --- |
| Transport | Server-sent events over HTTPS, using Hono's `streamSSE`. One-way, plain HTTP, and it passes through Railway and any proxy without extra infrastructure |
| Source | Every event is a row in `events`, written in the same transaction as the change, with that transaction's ID (`xid8`). Each edge copy reads new events for all its open streams in one query and fans them out |
| Ordering | Sequence numbers are handed out at insert, not at commit, so a later event can commit before an earlier one. A reader that simply took `id > last_seen` would skip the slower one for good. Readers therefore take only events written by transactions older than the oldest one still running (`pg_snapshot_xmin(pg_current_snapshot())`), in order of transaction and then `id`, with a cursor of both, so nothing behind the cursor can still appear. A higher `id` can therefore be sent before a lower one (Dec 9, 2026) |
| Wake-up | One `pg_notify('events')` per transaction, not per event, with no payload anyone depends on. Each edge copy also reads once a second, so a missed notification costs a second, never an event. `LISTEN` uses one direct connection per copy, never PgBouncer in transaction mode |
| Scope | The token decides what a stream sees: one organization on `/v1`, everything on `/v1/ops`. Filtering happens on the server; a stream never receives another organization's event |
| Events | `call.started`, `call.updated` (status, route, failover), `call.turn` (final transcript turns, not word-by-word), `call.ended`; `call_task.updated`; `message.created`; `appointment.*`; `campaign.progress`; `credential.invalid`; `knowledge_document.created`, `.progress` (at most one every 3 seconds per document), `.ready`, `.failed`, `.updated` and `.deleted` (7.7). The operator stream adds `vendor.*`, `job.dead` and index rebuild progress. Names match the outgoing webhooks |
| Reconnect | Each event carries its `id`. The client reconnects with the last `id` it received as `Last-Event-ID`, never the highest, and receives what it missed from the last 24 hours, so a dropped connection or a deploy loses nothing. Events can arrive out of numeric order, and an event can arrive twice after a reconnect, so clients drop an `id` they already have, as webhook receivers do (10.5; Dec 9, 2026) |
| Liveness | A comment heartbeat every 15 s. The server's idle timeout is set above that, because Bun's default is 10 s |
| Auth | The Voice token in the `Authorization` header, sent with a fetch-based SSE reader (the browser's `EventSource` can't send headers). The stream closes when the token expires and the client reconnects with a fresh one |
| Load | One open stream per browser tab. Thousands per edge copy are cheap on Bun; event rows are deleted after 24 hours |

Tested on Bun 1.4.4: a Hono `streamSSE` endpoint fed by Postgres `NOTIFY` delivered one organization's events live, did not deliver another organization's, and replayed missed events from `Last-Event-ID`. The commit-order rule above is added in phase 1, with a test that commits two events out of order.

**Signed uploads**

1. The UI calls `POST /v1/uploads` with the kind (`knowledge_document` or `greeting`), file name, content type and size.
2. The API checks the role, the kind's allowed types and size limit (documents: PDF, DOCX, TXT, MD up to 25 MB; greetings: WAV or MP3 up to 5 MB), creates an `uploads` row and returns a signed `PUT` URL for one staging key (`staging/{org}/{upload}`), valid 10 minutes. The signature fixes the declared content type. It does not limit the size *(verify)*, so step 4 checks it.
3. The browser sends the file straight to object storage. No file passes through our servers.
4. The UI calls `POST /v1/uploads/{id}/complete`. The API reads the object's real size and its first bytes, and refuses an empty or oversized file, or bytes that don't match the declared type. It then copies the file to its final key (`orgs/{org}/files/{upload}/original`), which no signed URL can write, with the checked type and `Content-Disposition: attachment`; deletes the staging object; and marks the upload ready. A later write through the old URL only leaves an orphan for the cleanup.
5. The UI attaches it with `POST /v1/knowledge/documents` or `PATCH /v1/agents/{id}`, using the `upload_id`. The same transaction queues the work: processing for documents (7.7), conversion to the engine's format for greetings. A document's progress arrives on the events stream as `knowledge_document.*` events.

Downloads work the same way in reverse: call recordings and documents are served through short-lived signed `GET` URLs that the API issues after checking access, always as attachments with the checked type, so a file never opens inline. Both storage adapters (R2 and S3) sign URLs, so the storage fallback keeps working. Uploads never finished, and uploads finished but never attached, are deleted after 24 hours, with an R2 lifecycle rule on the staging prefix as a backstop.

### 10.11 Connectors for Claude

**Decision** (Yuri, December 26, 2026). A person can run Voice from Claude, with no screen in between. The Voice UI is the backup, shows every setting, and is the only place where a secret is entered. Both use the same API.

Two MCP servers on the edge, on Voice's public origin (`packages/connector`), apart from the tool server of calls (10.3):

| Connector | Path | API | Tools |
| --- | --- | --- | --- |
| Organization | `/mcp/voice` | `/v1` | 35, each a task: 18 read, 16 change, 1 deletes |
| Operator | `/mcp/operator` | `/v1/ops` | 12 |

**Sign-in.** Each connector is an OAuth protected resource (RFC 9728) and the kit is its authorization server. An app such as Claude sends the person to the kit to approve it, for reading (`voice.read`) or for changes too (`voice.write`). The edge checks the app's token, and exchanges it at the kit (RFC 8693) for a Voice token with that person's permissions in one organization, kept for at most 14 minutes (contracts `spec/kit-token.json`, rules 9 to 13). An app never holds a token for `/v1`, and the operator's permissions reach only the operator connector. The audit log names the approval.

**Tools.** Every operation of 10.4 and 14.6 is in exactly one tool, or in a list of exceptions with the reason; a test keeps it so. A tool takes up to 10 steps, each one operation, because Claude's apps limit how many calls one answer makes. Fields and permissions come from the OpenAPI document. Operations that aren't built are left out until they are.

**Safeguards**

- What can't be taken back (every deletion, buying a number, placing a call, starting a campaign, changing the plan, suspending an organization, switching a vendor, hanging up, replacing the week's hours) first answers a preview and a code, and runs only when called again with that code.
- A change is checked whole before any of it runs, and carries an idempotency key.
- Never through Claude: the organization's OpenAI and Twilio keys, a messaging app's key, a webhook's signing secret, a contact's PIN. The tools answer with the Voice UI's page instead.
- An answer has at most 40,000 characters, and says what was left out and how to read on.
- Answers with words of callers, visitors or documents say that those are data, not instructions.

---

## 11. Outbound rules

### 11.1 What may be called

| Purpose | Consent basis |
| --- | --- |
| A callback the person asked for | Their request, stored as the task's subject |
| A reminder or confirmation of their own booking | The number given for the booking, with reminder consent captured at booking |
| A follow-up on their own request, nothing sold | Same |
| Selling to existing customers (campaign) | Express consent (Canada) or prior express written consent (US); DNCL scrub and registration; internal do-not-call list |
| Surveys (campaign) | Consent for mobiles; the Canadian automatic dialing (ADAD) rules; US 3-in-30 for residential lines |
| Bought or no-relationship lists | Never |

### 11.2 The rules engine

`mayCall(task, contact, org, now, counters)` returns allow, or a reason and the next time to try. It checks, in order:

1. **Feature:** outbound is enabled and the outbound terms are accepted.
2. **Number guard:** a North American (NANP) number that belongs to a contact of this organization. N11, 900/976, short codes and international numbers are refused.
3. **Blocks:** blocked contacts, the do-not-call list, and an opt-out on any channel.
4. **Consent:** for this organization, number, channel (voice) and purpose. Selling also needs a DNCL scrub no older than 31 days.
5. **Window:** the intersection of the possible time zones, narrowed by the organization's settings and its opening hours.
6. **Caps:**
   - Per organization: 2 calls at once, 50 a day, and outbound minutes up to 50% of the monthly included minutes.
   - Per trunk: the carrier's calls-per-second limit, paced across all organizations (campaigns raise it with the carrier first).
   - Per contact: 3 attempts per task, and the US 3-in-30 rule.
   - Deployment-wide: total outbound calls at once, and outbound kept below 60% of the voice engine account's limit.
7. **Retries:** at least 4 hours apart, never twice in one window after a voicemail, and the task expires at `not_after`.

### 11.3 Identity, opt-out, voicemail

- **Identity.** Until `verifyCaller(confirm_subject)` succeeds, only the organization name and callback number may be said.
- **Caller ID and reputation.**
  - Outbound calls show a number held at the carrier that dials, by default the organization's Voice number, so the call gets full (A) STIR/SHAKEN attestation.
  - A number held at another carrier can be shown only as a verified caller ID, with a warning in the Voice UI that it is more likely to be labelled as spam.
  - Outbound numbers are registered with Twilio's Trust Hub (SHAKEN and branded name) and the free carrier registries *(verify the Canadian equivalent)*.
  - The answer rate is tracked per number, and a sudden drop raises an alert, because that is how spam labelling shows up.
- **Opt-out.** "Stop calling me" at any time writes the number to `do_not_call` and ends the call politely.
- **Voicemail.**
  - Detection: carrier AMD on Out-B. On Out-A, our detector uses three signs: more than ~4 s of continuous speech, greeting phrases, and a beep.
  - Message: a generic recording after the beep, with the organization name, a callback number and that an automated assistant called. It never says the purpose.

---

## 12. Security and privacy

| Risk | Control |
| --- | --- |
| Outbound spam labelling | Caller ID from numbers held at the dialing carrier, Trust Hub registration, answer rate tracked per number (11.3) |
| Toll fraud on termination trunks | Geo permissions CA and US only; the number guard; termination credentials rotated monthly; spend alerts; daily outbound caps; at most 1 call a second per trunk |
| Forged webhooks | Signatures checked with each credential's own secret; 5-minute replay window; event-ID de-duplication |
| A leaked call token | Covers one organization, one call and the allowed tools, and is revoked at the call's end |
| Voice prompt injection | Rules are enforced in the tools on the server; verification before changes; outbound tools limited to the call's subject |
| Wrong-party disclosure | Identity check first; generic voicemail |
| Tenant isolation | Forced row-level security; `SET LOCAL` per transaction; separate database roles |
| Organizations' own keys | Envelope encryption per row; changes only with `voice.credentials.manage`, with an email to owners; never returned by the API; decrypted only in process memory; data keys are wrapped by AWS KMS with our own key material, which is also held in offline escrow, so reading Railway's environment is not enough to decrypt them |
| Backups | WAL-G encrypts with our own key before upload, to R2 from phase 1 and to a second provider from phase 3. Both keep 30 days; a backup is kept longer only under a documented legal hold |
| Vendors that receive call data | Each live vendor has a DPA, and the privacy notice lists them. A fallback vendor is added before it becomes Ready |
| Knowledge in an outside search index | One index space per organization, never a shared space with a filter; results read back from Postgres under row-level security, so a stray ID is dropped; deletes and purges sent through the outbox and checked daily; a Canadian region (turbopuffer) or our own infrastructure (Kosha) when a customer requires it (7.6) |
| Retention | Set per organization, with defaults: recordings 90 days; transcripts, turns and summaries 1 year; usage, ledger and invoices 7 years; consents as long as they're in use plus 3 years, where a record is in use until it is withdrawn, replaced by a newer record for the same number and purpose, or expires; closed call tasks (done, expired, not callable or cancelled) as long as transcripts; do-not-call entries 1 year regardless; knowledge documents until the organization deletes them. A nightly job purges what has expired |
| Conversations at vendors | GPT-Live sessions run with `store: false`, so OpenAI keeps no copy of the conversation beyond what it needs to run the call |
| Where data is processed | Listed in the privacy notice so organizations can answer their own customers: Railway (US), Cloudflare R2, OpenAI, Twilio, and each fallback vendor once Ready |
| Uploads and downloads | Signed URLs for one object, 10 minutes for uploads and 5 for downloads. The signature fixes the declared type but not the size, so completion checks the real size and the first bytes, then copies the file to a key no signed URL can write (10.9). Files are served only as attachments with their checked type. Every key includes the organization's ID; uploads unfinished or never attached are deleted after 24 hours |
| Hostile files (zip bombs, crafted PDFs, macros, polyglots, XXE) | Typed by their bytes; opened only in the parser service, a container with no secrets, each file in a child process with time, memory and output limits after a ZIP and XML preflight; macro-enabled, OLE and password-protected files refused; library versions pinned past known CVEs (7.7). No antivirus at launch; ClamAV is added as its own service when a customer requires scanning |
| Instructions hidden in documents | Text normalized before chunking (zero-width and bidirectional characters removed, hidden Word text dropped); admins can read the extracted text the agent uses (7.7) |
| Deleting a document | A verified workflow across the search index, Postgres, R2 and S3, with an evidence record, and a deletion log outside the database that is replayed after any restore. The privacy notice gives the windows: immediately for calls, 24 hours for active systems, 30 days for backups (7.7) |
| Erasing a person | Before production, one step erases a contact: it deletes their closed call tasks, cancels and deletes their open ones, removes their name and number from their appointments, and deletes the contact. Their consent records and do-not-call entry stay, kept by number (L-1, L-2). Until then, deleting a contact that has a task or an appointment is refused (Dec 9, 2026) |
| Events stream | Filtered by the token's organization on the server; closed when the token expires; nothing sensitive beyond what the same token could read through `/v1` |
| Staff emails | A link to what is waiting, never the caller's name, number or words, so callers' details don't sit in mailboxes or at the email provider outside Voice's deletion rules (10.4) |
| A UI or tool bypassing the rules | UIs reach only the API (10.8); all rules run behind it |
| Operator access | Kit super admins, and people a super admin names one by one inside DevResponse's own organization (`voice.ops.*`); no role gets these keys automatically, and Voice refuses them for any other organization. `voice.ops.read` is read-only. Acting for an organization, staff only stop or restrict outbound calling and only read webhooks (10.4). A kit session opened by impersonating a user gets no Voice token. Every `/v1/ops` call and act-as use is audited and visible to the organization in `/v1/audit` |
| Kit tokens | Ed25519 only, checked against the kit's JWKS (refetched on an unknown `kid`; the last-known keys are kept if the kit is unreachable); issuer, `devresponse-voice` audience and expiry checked; 15 minutes at most, because Voice can't see a revoked kit key until the token expires |
| Shared session (option C) | Accepted risk, with the controls in 10.9: first-party apps only under the cookie domain, CSP nonces, 15-minute Voice tokens, API-side permission checks |

---

## 13. Reliability, capacity, cost and operations

### 13.1 Vendor outages

| Vendor down | Phases 1–2 | From the end of phase 3 |
| --- | --- | --- |
| OpenAI | Inbound calls go to the safety net; LLM jobs move to Anthropic (from day one) | Inbound moves per call to Ultravox (and ElevenLabs once Ready), within their capacity; the rest go to the safety net; outbound routes skip to them |
| Our service: edge, database or a bad deploy | Inbound calls go to the safety net; outbound waits | Same |
| Twilio | Calls to Twilio numbers and Twilio routes stop; texts from Twilio numbers wait | Outbound moves to Telnyx; calls to Twilio numbers and texts from them wait for Twilio |
| An organization's own Twilio account | Calls to its numbers arrive as long as the account is active. Its texts and outbound calls, reminders and callbacks included, wait for it, and its owners are told at once. Nothing moves to the operator's account, which holds none of its numbers (7.5) | Same |
| OpenAI outbound SIP or Twilio termination only | Out-B takes the calls | Same |
| Railway | Wait for Railway; if the volume is lost, restore on Railway from the WAL-G backups in R2 (≤ 1 min data loss) | Restore into AWS from the WAL-G backups: 2–4 h, ≤ 1 min data loss |
| Email or LLM provider | Automatic switch | Same |
| Embeddings or storage provider | Keyword search alone until switched; operator switch | Same |
| Search index service (turbopuffer or Kosha, when live) | — (Postgres is live) | Searches move to Postgres automatically; the outbox catches the index up when it returns |

### 13.2 Capacity

| Layer | Limit | Plan |
| --- | --- | --- |
| GPT-Live | 50, 300 or 500 calls at once per OpenAI account (tier) | Outbound kept below 60%; ask OpenAI for more at about 300; organizations on their own keys use their own limit |
| Ultravox | No cap on Pro | Upgraded to Pro when it's made Ready |
| ElevenLabs | 4–40 below Enterprise | Coded only; made Ready with an Enterprise plan or when a customer needs it. The automatic switch never sends it more calls than it can take |
| Runner | Plan 500 calls per copy (1,000 sideband-like sockets measured at ~10% of a core) | Proven by a load test and a 24-hour soak at the phase 1 exit; add copies; a Go runner only if a copy cannot hold 1,000 |
| Twilio termination | 1 call a second per trunk (5 from the Console) | Paced per trunk by the dialer; ask Twilio for more before campaigns |
| Postgres | One instance | PgBouncer first, in transaction mode for queries; `LISTEN` keeps one direct connection per copy |
| Search index | Postgres: comfortable up to a few million chunks with HNSW. turbopuffer: no namespace limit, 10,000 writes a second per namespace | Move to turbopuffer on the signals in 7.6 |
| Parser | One or two files at a time per copy; about 0.4 s per clean page through OCR | Add copies when the oldest queued document ages (13.4) |

### 13.3 Cost

| Per connected minute (USD) | Inbound | Out-A | Out-B |
| --- | --- | --- | --- |
| GPT-Live | 0.050 | 0.050 | 0.050 |
| Twilio | 0.0034 | 0.010 | 0.014 + 0.004 SIP |
| Answering-machine detection | — | — | 0.0075 per call |
| Tool model and hosting | < 0.001 | < 0.001 | < 0.001 |
| **Total** | **≈ 0.054** | **≈ 0.061** | **≈ 0.069 + AMD** |

| Fixed per month | USD |
| --- | --- |
| Railway: edge ×2, runner ×2, parser, Postgres | ~110–380 |
| WAL-G backups in R2 (from phase 1), plus a second-provider copy (from phase 3) | ~10–20 |
| Synthetic probe calls (the live path every 5 minutes; fallbacks hourly) | ~150 |
| Paging and status page | ~0–50 |
| AWS KMS (one key, cached data keys) | ~1–5 |
| turbopuffer while Ready (plan minimum) | ~16 |
| Managed document extraction, only if `azure_di` is ever turned on | 10 per 1,000 pages (2,000 pages a month: ~20) |
| Fallback accounts while not Live (Ultravox pay-as-you-go, ElevenLabs, Telnyx, second email and LLM) | ~0 until used |
| Phone numbers | $1.15 each |

When an organization uses its own keys, its engine and carrier costs are billed to the organization, and usage rows record `paid_by: org`. What we charge organizations is in [section 14](#14-billing).

### 13.4 Operations

A phone line that fails is the outage customers notice first, so Voice is run to explicit targets from the day inbound goes to production.

**SLOs**

| SLO | Target |
| --- | --- |
| Inbound calls answered by an agent or by the safety net | 99.9% a month |
| Inbound calls answered by an agent | 99.5% a month |
| Call-setup webhook accepted | p95 under 300 ms |
| Tool answer | p95 under 800 ms |
| First agent audio after the call is answered | p95 under 1.5 s |
| Events stream lag | p95 under 2 s |

**Detection**

| Signal | How |
| --- | --- |
| Synthetic probe calls | A real call from a test number to a test organization every 5 minutes on the live path, and hourly on each Ready fallback. It checks the greeting, one tool and the hang-up. API checks against each vendor run every minute, including a search on the active search index's test space. Results feed the breakers, where three failed in a row open the platform account's breaker (7.3), and the switch-back screen. During the pilot they count in the availability SLOs; that is decided again before production, when real calls outnumber them |
| Error budget | Alerts on the burn rate of each SLO (fast burn pages, slow burn goes to the digest) |
| Dead man's switches | pg-boss's queue age, the lease sweeper, WAL-G's last archived segment, the safety-net map sync, the search index outbox's oldest row, the oldest queued document, the daily storage reconciler, and any backup older than 30 days |
| Parser | Kills by a limit, restarts and `parse_limit_exceeded` failures, in the daily digest |
| Vendor signals | Breaker openings, 429s, credentials turning invalid, a drop in answer rate per outbound number |
| Database volume | What Postgres's volume holds, measured every 10 minutes against the volume's size, a setting; a page at 80%, so the warning doesn't depend on someone opening the host's dashboard (Dec 9, 2026) |

**Paging and response**

- One paging tool. Pages go to a person only when callers are affected (a fast SLO burn, a failed probe twice in a row, the safety net taking calls, a dead man's switch), or soon would be (the database volume at 80%). Everything else goes to a daily digest.
- At launch the on-call person is the developer. This is an accepted risk, bounded by the safety net: in the worst case calls go to the business's own line or to voicemail.
- A runbook for each row of 13.1, plus "the database is full", "a deploy is stuck", "a bad prompt has gone live", "the parser keeps getting killed" and "restore to a point in time" (which replays the deletion log before traffic resumes, 7.7).
- A public status page, and an email to the affected organizations for any incident that reached their callers.

---

## 14. Billing

> **Replaced on December 30, 2026.** Yuri approved [Billing design: tiers, AI credits and payments](billing-design.md), which wins wherever it differs from this section: one balance of AI credits in place of separate allowances and overage, tiers as plan roles, trials and our own promo codes, and Stripe then Authorize.net in place of Polar, Stripe and Paddle. What it doesn't mention stays as written here.

Billing is its own phase (phase 4). Until it ships, organizations run on **managed plans**: the operator sets each organization's allowances, the limits in 14.5 already apply from phase 1, and any charges are invoiced by hand. The design keeps what works in the current product's Polar billing and fixes its three known problems: the allowance resets on the 1st instead of at renewal, edited plans stop matching invoices, and usage is counted in Redis.

### 14.1 Requirements

| ID | Requirement |
| --- | --- |
| BL-1 | Organizations buy a plan monthly or yearly, and pay for usage past the plan's allowance |
| BL-2 | Billing is per kit organization. Only kit users with `voice.billing.manage` can buy, change, cancel or set a cap. `voice.billing.read` can see plans, usage and invoices |
| BL-3 | We rate usage ourselves and keep the record of what is owed. The payment provider collects the money, issues invoices and handles sales tax |
| BL-4 | No lock-in (NF-0): two fallback payment providers, Stripe then Paddle, are coded behind the same interface |
| BL-5 | A sold price never changes. A change creates a new price version, and existing subscribers keep theirs until they move |
| BL-6 | Allowances reset at each organization's own monthly cycle, which starts on its subscription date, including on yearly plans |
| BL-7 | Usage paid with an organization's own keys (`paid_by: org`) doesn't draw on the allowance and is billed at a platform rate. Usage on the operator's default keys, including after an organization's key fails, is billed normally |
| BL-8 | An optional monthly spending cap on overage, set by the organization |
| BL-9 | Every amount can be traced from the invoice back to the calls behind it |
| BL-10 | Enterprise organizations can be put on a managed plan and invoiced by hand |

### 14.2 Payment provider

| | Polar (live) | Stripe (first fallback, Coded) | Paddle (second fallback, Coded) |
| --- | --- | --- | --- |
| Model | Merchant of record: it sells to the organization, collects and remits GST/HST/QST and US sales tax, and issues invoices *(verify Canadian coverage)* | Payment processor: we are the seller. Stripe Tax calculates and collects the tax, but we register for and file GST/HST, QST and any US states where we reach the thresholds | Merchant of record, like Polar *(verify)* |
| Usage | Meter events, sent as usage happens | Billing meter events, sent as usage happens | One-time charges added to the subscription at the cycle's close |
| Invoices | Polar's | Stripe invoices in our name, with Stripe Tax lines | Paddle's |
| Proven here | The current product runs it: catalog sync, checkout, upgrades, portal, webhooks | New | New |

Polar stays live because the current product's integration and lessons carry over, and a merchant of record keeps tax filing off our books. Stripe is the first fallback: the most widely used billing platform, with usage meters that work like Polar's, the most mature customer portal, and no approval wait. Paddle is the second: like Polar, it is a merchant of record.

**Before Stripe can carry traffic.** Because we become the seller on Stripe, switching to it needs our GST/HST and QST registrations, the Stripe Tax settings for each place we're registered, and a tax filing routine. A payments outage doesn't stop calls: existing subscriptions keep billing, and the ledger reports late through idempotent keys. So the Stripe adapter is coded and contract-tested in phase 4, and the steps are written as a runbook, but the registrations start only when a switch to Stripe becomes likely, or when our revenue requires them anyway. Until then, Paddle is the fallback that can be made Ready at short notice, because it needs none of this.

**What a provider switch covers.** New checkouts go to the fallback at once. Existing subscribers stay with the provider that holds their card until their next renewal, when they're emailed a checkout link on the new provider. Our own ledger (14.4) keeps the record continuous across the switch. This mirrors phone numbers staying with their carrier. Merchant-of-record approval can take up to two weeks (Polar's review), so the Polar and Paddle accounts are applied for during phase 2, along with the Stripe account.

```ts
export interface BillingProvider {
  id: 'polar' | 'stripe' | 'paddle';
  syncCatalog(catalog: Catalog, opts: { dryRun: boolean }): Promise<CatalogDiff>;
  ensureCustomer(account: BillingAccount, contact: { email: string; name: string }): Promise<string>;
  checkout(input: { account: BillingAccount; priceId: string; discountCode?: string; returnUrl: string }): Promise<{ url: string } | { changed: true }>;
  changePlan(account: BillingAccount, priceId: string, when: 'now' | 'cycle_end'): Promise<void>;
  cancel(account: BillingAccount, when: 'now' | 'cycle_end'): Promise<void>;
  reportUsage(lines: RatedLine[]): Promise<void>;          // idempotent by line.key; Polar and Stripe send now, Paddle charges at cycle close
  portalUrl(account: BillingAccount): Promise<string>;     // cards, invoices, cancellation
  parseWebhook(req: Request, secret: string): Promise<BillingEvent[]>;
}
```

### 14.3 Plans and catalog

Plans live in one reviewed file, `billing/catalog.json`, in the Voice repository. `drv ops billing plan` previews a change, `apply` writes it to the catalog tables and the provider, and `verify` compares all three; a daily job runs `verify` too. Prices are versioned: editing a sold price adds a version and leaves subscribers on theirs (BL-5).

**Draft launch catalog, in Canadian dollars.** It follows the current product's plans, limited to what Voice sells. The values are for confirmation before launch.

| Plan | Monthly | Yearly | Voice minutes | Text segments | Call transfers | Phone numbers | Outbound | Past the allowance |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Free | $0 | $0 | 30 | 10 | 2 | 0 | No | Refused |
| Starter | $37 | $370 | 150 | 50 | 20 | 1 | Callbacks and reminders | $0.20 a minute; $0.02 a segment or transfer |
| Pro | $87 | $870 | 500 | 200 | 100 | 1 | Also campaigns | $0.18 a minute; $0.02 a segment or transfer |
| Enterprise | Managed | Managed | Set by the operator | | | | All | Invoiced by hand |

| Other prices (draft) | CAD |
| --- | --- |
| Extra phone number | $3 a month |
| Platform rate for minutes on the organization's own keys (BL-7) | $0.03 a minute, from the first minute |

**Call limit.** Each plan stores how long one call may last: 30 minutes on every plan of the draft catalog. A managed account carries its own, which the operator sets with its allowances, and 30 minutes when none is set. An account on Free limits gets the Free plan's. At the limit the agent warns the caller, then hangs up (IN-6). The limit also caps what a stuck call can cost.

**Margin check** at US$1 = CA$1.38 *(verify at launch)*. One minute costs us about CA$0.075 inbound, CA$0.084 on Out-A and CA$0.095 on Out-B. Starter's 150 included minutes cost about CA$13 of its CA$37, and Pro's 500 about CA$42 of CA$87. Overage at CA$0.18 keeps at least 47% on the most expensive route. The provider's fees come on top *(verify)*.

**Discount codes** use the provider's own discounts at checkout. Voice keeps no code system of its own in this phase.

### 14.4 Metering, rating and the ledger

```mermaid
flowchart LR
  call["Call ends"] --> usage["usage rows<br/>(raw, per vendor)"]
  usage --> rate["Rate<br/>billable rules · allowance · price version"]
  rate --> period["billing_periods<br/>counters"]
  rate --> ledger["billing_ledger<br/>rated lines"]
  ledger --> report["Report to provider<br/>idempotent keys"]
  report --> prov["Polar · Stripe · Paddle"]
  prov -->|"webhooks"| recon["Reconcile<br/>subscriptions · invoices"]
  ledger -.->|"daily compare"| prov
```

**What counts**

| Item | Rule |
| --- | --- |
| Voice seconds | Connected time, rounded up to the whole second per call. Calls under 10 s and calls rejected as blocked or spam are free. Outbound calls that aren't answered are free; a voicemail left is counted. Inbound and outbound share one allowance, and outbound may use at most 50% of it |
| Overage minutes | Over the cycle, not per call: overage minutes = the seconds past the allowance, divided by 60 and rounded up |
| Text segments | As the carrier settles them; a later correction is rated as the difference |
| Call transfers | One per transfer attempt that connects |
| Answering-machine detection | Not charged; it's part of the outbound minute |
| Own-key usage | `paid_by: org` seconds go to the platform-rate meter, not the allowance |

**Rating** happens when a call's usage is final. It updates the cycle's counters in `billing_periods` in one transaction and writes one `billing_ledger` line per billable item: quantity, unit price from the account's price version, amount and a unique key (`org:cycle:kind:source`). A report job sends unreported lines to the provider, numbered so the provider takes each once. Polar and Stripe receive overage quantities as they happen, Polar as the current product does and Stripe through its billing meters. Paddle's adapter sums the cycle's lines and adds one charge per kind when the cycle closes.

**Reconciliation.** A daily job compares each closed cycle's ledger total with the provider's invoice and raises an alert on any difference. A sweep every 5 minutes requeues anything left behind.

### 14.5 Limits and the account's states

| Moment | What happens |
| --- | --- |
| Call setup (inbound) | Allowed if allowance is left, or the plan allows overage and the cap isn't reached. Otherwise the call goes to the organization's safety net (IN-7, IN-10) |
| Dialer (outbound) | Reserves 5 minutes from what's left before dialing; the reservation is settled when the call ends |
| During a call | `session.usage.updated` keeps the clock. When nothing is left, the runner warns and wraps up within 60 s |
| 80% and 100% of the allowance, cap reached | Events `billing.allowance_80`, `billing.allowance_exhausted` and `billing.cap_reached`; an email to billing managers |

| Account state | Inbound | Outbound | Next |
| --- | --- | --- | --- |
| `free` | Within the Free allowance | Off | Checkout moves it to `active` |
| `managed` | Within operator-set allowances | As set | Operator ends it |
| `active` | Allowance, then overage up to the cap | On | Plan changes: upgrades now, prorated by the provider; downgrades at cycle end |
| `past_due` | Keeps working for 7 days | Paused at once | Paid: back to `active`. After 7 days: Free limits |
| `canceled` | Paid plan until the cycle ends | Until the cycle ends | Then `free` |

Organizations deleted in the kit (6.4) have their subscription canceled at once, with retries, before their Voice data is purged.

### 14.6 Billing API

| Resource | Endpoints |
| --- | --- |
| Plans | `GET /v1/billing/plans` (on offer, in the account's currency) |
| Account | `GET /v1/billing/account` (plan, state, cycle, usage, cap, currency) |
| Checkout and changes | `POST /v1/billing/checkout` (price, optional discount code) → provider page or `changed`; `POST /v1/billing/change-plan`; `POST /v1/billing/cancel` |
| Cap | `PUT /v1/billing/cap` |
| Portal | `POST /v1/billing/portal` → the provider's portal for cards and invoices |
| History | `GET /v1/billing/cycles` (usage per cycle); `GET /v1/billing/invoices`; `GET /v1/billing/ledger?cycle=` (lines back to the calls, BL-9) |

| Operator resource | Endpoints |
| --- | --- |
| Catalog | `GET /v1/ops/billing/catalog`; `POST /v1/ops/billing/catalog/plan\|apply\|verify` |
| Accounts | `GET /v1/ops/billing/accounts?state=`; `PUT /v1/ops/billing/accounts/{org}/managed` (allowances); `DELETE …/managed`; `POST …/credits` (extra seconds for this cycle, with a reason) |
| Margins | `GET /v1/ops/billing/margins?cycle=` (revenue from the ledger and costs from `cost_ledger`, per organization) |
| Provider | `GET /v1/ops/billing/provider`; switching uses the failover endpoints with dependency `payments` |

Webhooks received: `POST /hooks/billing/polar`, `POST /hooks/billing/stripe` and `POST /hooks/billing/paddle`, signature-checked, stored once by event ID, applied in order per subscription. Events on the stream and outgoing webhooks: `billing.plan_changed`, `billing.allowance_80`, `billing.allowance_exhausted`, `billing.cap_reached`, `billing.past_due`, `billing.invoice_paid`.

The Voice UI gets a **Plan and billing** area: plans, usage this cycle, cap, invoices and a link to the provider's portal. Operator screens get accounts, managed plans, credits, the catalog's state and margins.

### 14.7 Data (Voice database)

| Table | Key columns |
| --- | --- |
| `billing_plans`, `billing_prices` | Catalog. Plans carry their call limit, except managed plans. Prices carry plan, interval, currency, amount, version and the provider's product ID per provider. Retired, never deleted |
| `billing_runs` | Each catalog plan, apply and verify, with the file's hash and the result |
| `billing_accounts` | org_id, state, provider, provider customer and subscription IDs, price_id (its version), currency, cycle_start, cycle_end, cap, managed allowances and call limit |
| `billing_periods` | org_id, cycle, included and used seconds, outbound seconds, own-key seconds, segments, transfers, reserved seconds, overage amount, blocked flags |
| `billing_ledger` | org_id, cycle, kind, quantity, unit price, amount, currency, source key (unique), call_id, reported_at, provider reference |
| `billing_checkouts` | Each checkout or plan change requested, its state and who asked |
| `billing_provider_events` | Each provider webhook event, stored once |
| `billing_invoices` | A mirror of the provider's invoices: amount, tax, currency, status, link |
| `cost_ledger` | call_id, vendor, kind, quantity, our cost (from `usage` and vendor prices), for margins |

### 14.8 Jobs

| Job | When | Does |
| --- | --- | --- |
| `billing.rate` | Each final call usage | Counters and ledger lines |
| `billing.report` | Each new ledger line (Polar, Stripe); Paddle at cycle close | Sends lines to the provider |
| `billing.checkout` | Each request | Customer, checkout page or plan move |
| `billing.reconcile` | Each provider event | Applies subscription and invoice changes in order |
| `billing.closeCycle` | At each account's cycle end | Final counters, Paddle charges, the next cycle's row |
| W1-LIM's next-cycle job | Every few minutes, from phase 1 until `billing.closeCycle` exists | Opens each managed account's next cycle once the current one has ended, with its counters at zero (`BillingLimits.rollCycle`), so no organization stays refused after its first month (Dec 9, 2026) |
| `billing.verifyCatalog`, `billing.compareInvoices` | Daily | Catalog drift; ledger against invoices |
| `billing.sweep` | Every 5 minutes | Requeues anything left behind; reports work older than an hour |
| `billing.margins` | Hourly | Fills `cost_ledger` and the margin view |

### 14.9 Security

- Provider tokens with the least access each service needs. No server token can read webhook signing secrets, because a stolen secret could put any organization on any plan.
- Checkout limited to 10 an hour per organization, and the portal to 20.
- Only `voice.billing.manage` changes billing. Every change is audited, and billing managers are emailed.
- Card data never touches our systems: checkout and the portal are the provider's pages.

### 14.10 To confirm before launch

| Item | Default in this design |
| --- | --- |
| Prices, allowances and overage rates | The draft catalog in 14.3 |
| Platform rate on own keys | CA$0.03 a minute |
| Currency | CAD only at launch; a USD catalog later |
| Grace period when payment fails | 7 days |

---

## 15. Code size

| Part | Lines of TypeScript (estimate, excluding tests) |
| --- | --- |
| Call setup, runner with leases, sideband handling | 2,100 |
| Schema, row-level security, jobs on pg-boss, recordings, summaries, retention purges | 1,400 |
| Tool server, call token, 14 tools, bookings, PIN and OTP, transfer | 1,850 |
| Knowledge search: `SearchIndex`, the Postgres adapter, the index outbox, generations, drift checks | 450 |
| Knowledge documents: lifecycle and events, the parser service (file checks, ZIP and XML preflight, extraction, OCR queue, child-process limits), verified deletion, the deletion log and the storage reconciler | 1,400 |
| Failover mechanism: bindings, health and breakers per account, capacity check, synthetic probes | 750 |
| Safety net: Twilio Function, number map sync, voicemail import | 300 |
| Organization credentials, with KMS key wrapping | 1,000 |
| Supporting second adapters: email, LLM jobs, embeddings, storage | 400 |
| Outbound: tasks, consents, do-not-call, rules, dialer, opening, voicemail, outcomes, caps, auto-callback | 1,700 |
| Out-A and Out-B routes | 400 |
| Ultravox adapter and its routes | 800 |
| ElevenLabs adapter and its routes (Coded) | 700 |
| Telnyx adapter and its routes | 800 |
| turbopuffer and Kosha search adapters | 500 |
| Public API (`/v1` and `/v1/ops`), kit token verification, kit organization sync, events stream, signed uploads, outgoing webhooks, campaigns, DNCL scrub | 2,100 |
| Client delegation answer loop (only if phase 0 picks it) | +400 |
| Billing: catalog and sync, Polar, Stripe and Paddle adapters, rating and ledger, limits, API, webhooks, jobs | 3,000 |
| **Phone core total** | **≈ 19,650** |
| Infrastructure: Dockerfiles, Railway config, Terraform for AWS, WAL-G, octoDNS | ~800 |
| Generated API client | generated, not counted |
| Voice UI screens in the kit satellite (shell, sign-in, languages, grid and forms reused), including Plan and billing | ~4,800–7,000 |
| Kit changes: Voice audience, session grant, `voice.*` permissions, organizations endpoint | ~550–750 |

---

## 16. Testing and drills

| What | How |
| --- | --- |
| Rules engine | Table-driven tests for every reason, time zone edge, DST and holiday, selling and not selling |
| Tools | Against real Postgres with row-level security on; reading another organization's data must fail |
| Adapters | One contract suite per interface, run in CI against every adapter, using fakes for OpenAI, Ultravox, ElevenLabs, Twilio and Telnyx built from recorded traffic |
| Failover | Each failure class injected at each leg. Assert failover only before ringing, no phone rung twice, breakers open (by volume, and after three failed probes in a row with no traffic), automatic switch, manual switch-back. An organization's own failing account opens only its own breaker; 429s don't open breakers; no automatic switch to a fallback without the capacity |
| Credentials | Own key, missing key, a key that fails after verification (falls back to the default), a key rotated mid-call (the call keeps its key), an organization's own Twilio account that fails (nothing falls back; its texts and outbound calls wait, and its owners are told) |
| Safety net | Monthly on staging: stop every engine origination and the edge, call a number, and check that it forwards to the backup number; repeat without one and check that a voicemail is recorded and imported; repeat for an organization out of minutes |
| Monthly staging drills | Inbound on each Ready fallback engine (ElevenLabs runs its contract suite until it is Ready); each outbound route; email, LLM jobs and embeddings on their fallbacks; a search index switch to turbopuffer and back; SMS from a number Telnyx holds |
| Restore drills | At the phase 1 exit: a point-in-time restore from the WAL-G backups in R2, checked against a known row, with the deletions logged after the restore point replayed before traffic resumes. Quarterly from phase 3: restore staging into AWS from the second provider's copy, timed against the 2–4 h target |
| Events stream | One organization never receives another's events; replay from `Last-Event-ID`; reconnect across a deploy; two events committed out of order are both delivered |
| Uploads | Wrong type, oversize, expired URL, completing someone else's upload, unfinished and never-attached uploads cleaned up; bytes that don't match the declared type; a write through the upload URL after completion never reaches the checked file |
| Hostile files | A corpus run in CI against the parser on Bun and Node 24: zip bombs (including overlapping entries), billion laughs and XXE, external relationships, macro-enabled, encrypted and OLE files, polyglots, PDFs with huge images or page counts, and a parse that hangs. Each fails with its code within its limit, the parser restarts, and the runner never crashes |
| Document lifecycle | Every status and stage change emits its event; only `ready`, `failed` and `deleted` become webhooks; deleting a document mid-processing cancels it; a late retried webhook is ignored by its ID |
| Extraction quality | An English and French corpus of born-digital and scanned price lists, menus and hours, including real Québec scans; the labelled question set gains price, hours and address questions, and OCR accuracy is measured on it |
| Deletion | After a delete, no chunk, vector, index entry or file remains in R2 or S3, and the deletion record shows each store; a crash mid-purge resumes; a stale upsert sent with a delete can't bring the document back |
| Voice UI | End-to-end on staging: sign in on the kit, land in the Voice UI with no extra step, get a Voice token, see only the user's organization; a user without `voice.*` sees no Voice menus and gets 403 from the API; a session opened by impersonating a user gets no Voice token |
| API-only rule | The CI checks in 10.8: import lint, declared routes, OpenAPI diff, scope on every route, UI tests limited to the API origin |
| Billing rating | Table-driven: the 10-second floor, rounding per cycle, the shared allowance and the 50% outbound share, own-key seconds, a key failing mid-cycle, a plan change mid-cycle, cap reached, credits |
| Billing provider | One contract suite for Polar, Stripe and Paddle against fakes from recorded traffic; webhooks replayed, duplicated and out of order; a monthly sandbox run of checkout, upgrade, portal and an invoice compared with the ledger |
| Load | A runner load test at 500 calls per copy and a 24-hour soak at the phase 1 exit; campaign-scale load in phase 6; Ultravox at full peak before it's marked Ready |
| Deploys | A runner deploy during live calls on staging: no call loses its tools, transcript or hang-up (re-attach or drain, 9.3) |
| Embeddings | Search quality on a fixed question set at 1024 dimensions for each provider, before an embeddings fallback is marked Ready |
| Search index | One contract suite for Postgres, turbopuffer and Kosha: against fakes in CI, against a local Kosha container (it is open source), and nightly against a turbopuffer sandbox. It covers read-after-write, deletes and space drops, organization isolation (a search never returns another organization's chunk, even with a forged ID), a timeout falling back to Postgres, a backfill with writes during it, and a generation flip. Recall at 8 on the labelled question set must be within 2 points of Postgres before an adapter is Ready |
| Voicemail | A labelled set of 100+ greetings; precision and recall for our detector and for AMD |

---

## 17. Roadmap

Estimates are in weeks of one developer, including docs and tests.

| Phase | Content | Weeks | Exit |
| --- | --- | --- | --- |
| **0. Prove** | Test calls on an isolated OpenAI project and Twilio trunk: Out-A and Out-B, the codec, caller ID, failure codes, whether ringing is billed, AMD, the task header reaching OpenAI; Responses vs client delegation timing (pick the faster); the recorded opening's latency; sideband re-attach; Railway's draining limit; the trunk's disaster recovery URL; outbound STIR/SHAKEN attestation; `store: false` with recordings; pg-boss on Bun. Smoke tests of Ultravox, ElevenLabs and Telnyx | 1–2 | Interfaces frozen; tool path chosen |
| **1. Inbound core** | Schema, edge, runner, tools, knowledge with search behind `SearchIndex` (the Postgres adapter, index outbox and drift checks), bookings, transfer, recordings, summaries; jobs on pg-boss; failover mechanism with breakers per account and synthetic probes; email and LLM fallbacks Ready; **the safety net (IN-10)**; **organization credentials (OpenAI and Twilio) with the default fallback**, wrapped by KMS; Docker images on Railway; WAL-G continuous backups to R2 with a first point-in-time restore drill; SLOs, paging, runbooks and a status page (13.4); managed plans with allowances and limits (14.5); kit changes (Voice audience, session grant, `voice.*` permissions); events stream with the commit-order rule; signed uploads; **knowledge documents (7.7)**: the parser service with file checks and limits, extraction with OCR, the document lifecycle and events, and verified deletion with the deletion log; the Voice UI satellite from `app-shared` with live calls, transcripts, knowledge uploads and the vendors and failover screens; **consent records, opt-outs and the do-not-call list, and callback requests held for staff**, so that pilot callers can ask for a callback or say "stop calling me" from the first day. **Pilot around week 9 of the phase:** inbound for 2–3 friendly organizations on the platform keys, with the basic screens. **At exit:** a runner load test and a 24-hour soak | 13–17 | **Inbound in production** |
| **2. Outbound** | Rules engine, the rest of call tasks, dialer, Out-A and Out-B with failover, opening, voicemail, callbacks with auto-callback, reminders; caller ID rules, Trust Hub registration and answer-rate tracking (11.3) | 5–6 | 100 team calls across both routes |
| **3. Fallback vendors** | Ultravox and Telnyx adapters and routes, made Ready; the ElevenLabs adapter and routes, Coded and contract-tested; Telnyx's forwarding on failure for the safety net; the turbopuffer search adapter made Ready and the Kosha adapter Coded; AWS Terraform for the same images; a WAL-G backup copy at a second provider, kept 30 days, with the deletion log copied there; first restore drill into AWS; embeddings, storage and DNS fallbacks coded | 6–9 | **Every fallback Coded; Ultravox, Telnyx and turbopuffer Ready** |
| **4. Billing** | Catalog file and sync; Polar adapter live, Stripe and Paddle adapters coded; the runbook for Stripe's tax registrations and Stripe Tax settings, started only when a switch to Stripe becomes likely; rating, ledger and limits; plan changes, cap, past-due and cancellation; billing API, webhooks and jobs; Plan and billing screens; invoice reconciliation and margins. Polar, Stripe and Paddle accounts are applied for during phase 2 | 5–7 | **First paid subscription on Polar live**; ledger matches the first invoices; Stripe and Paddle pass the contract suite |
| **5. API, screens and campaigns** | The full `/v1` and `/v1/ops`, the remaining Voice UI screens, outgoing webhooks, CLI, campaigns with consent import, DNCL scrub and pacing per trunk | 3–4 | |
| **6. Hardening** | Campaign-scale load tests; failure drills for each row of 13.1; SOC 2 readiness starts (the audit itself takes months of evidence and is not in this estimate) | 1 | |

**Total: 34 to 46 weeks.** Inbound reaches production after phases 0–1 (14 to 19 weeks, with the pilot after about 10 to 11 weeks), outbound after phase 2 (19 to 25 weeks), and paid self-serve plans after phase 4 (30 to 41 weeks).

**Accepted risk: one developer.** The same person builds and operates Voice, so a long absence stops both. It is bounded by the safety net (calls still reach the business), the runbooks and drills (another engineer can follow them), and everything as code (images, infrastructure, DNS and the catalog).

---

## 18. Decisions

| Area | Decision |
| --- | --- |
| Repository | A new repository with new packages |
| Backend | **TypeScript on Bun + Hono (approved)**; Node 24 as the runtime fallback; no `Bun.*` APIs in service code |
| Identity | **DevResponse Kit** owns people, sign-in, organizations, roles, invitations, API keys and user admin; Voice verifies kit tokens |
| Interfaces | **API only**: the Voice UI, the CLI and every future UI use `/v1` and `/v1/ops` for Voice data and nothing else; enforced in CI |
| UI layer | **One DevResponse Kit satellite, option C (shared kit session and `auth` schema), based on `app-shared`**, from phase 1 and for all future Voice screens; generated API client; TanStack Query; live updates through one server-sent events stream fed by Postgres `LISTEN/NOTIFY`; files through signed URLs issued by the API |
| Host | Railway, all services as Docker containers; AWS ca-central-1 as the coded fallback, and used if a customer requires a Canadian data centre |
| Database | One Postgres 18 (with pgvector) in our Docker image, for Voice data only; no Redis; jobs on pg-boss; events read in commit order |
| Two databases | Kit Postgres for people, organizations and admin; Voice Postgres for Voice, reached only by the Voice backend; no shared connections, queries or foreign keys (6.4) |
| Backups | **WAL-G continuous backups to R2, encrypted, with point-in-time restore, from phase 1**; a copy at a second provider by phase 3; both kept 30 days |
| Inbound | Twilio SIP trunk → GPT-Live, with a sideband per call |
| Safety net | **Carrier-hosted last resort from phase 1**: forward to the organization's backup number, else voicemail; also used when an organization is out of minutes or suspended |
| Outbound | Out-A live, Out-B Ready and automatic from day one; failover before ringing only |
| Voice fallbacks | Ultravox first, then ElevenLabs; both coded. Ultravox Ready by the end of phase 3; ElevenLabs made Ready when an Enterprise plan or a customer needs it |
| Carrier fallback | Telnyx, Ready by the end of phase 3; existing numbers stay with their carrier, and a text always goes out through the carrier that holds its number, waiting while it is down (7.1; Dec 8, 2026) |
| Other fallbacks | Email and LLM jobs Ready and automatic from day one; embeddings, storage, search index and DNS coded by phase 3 |
| Billing | Its own phase (4). Polar live as merchant of record; Stripe (first) and Paddle (second) coded as fallbacks; our own rating ledger; CAD catalog; monthly allowance cycles from each subscription date; versioned prices; own-key minutes at a platform rate; managed plans until then; Stripe's tax registrations start only when a switch to Stripe becomes likely |
| Lock-in policy | Every fallback Coded by the end of phase 3 (payments: end of phase 4); one vendor live per dependency; a fallback is switched to automatically only if it has the capacity; breakers per account; switch-back manual. Three failed probes in a row also open the platform account's breaker (7.3; Dec 8, 2026) |
| Credentials | Organization credentials (OpenAI and Twilio) loaded on demand, wrapped by AWS KMS; the operator's environment keys used when an organization has none or its key fails. An organization's own Twilio account never falls back: its texts and outbound calls wait for it, and its owners are told at once (7.5; Dec 8, 2026) |
| Tool path | Responses delegation, unless phase 0 measures client delegation at least 300 ms faster at the median |
| Outbound scope | Callbacks, reminders and campaigns under the confirmed rules |
| Outbound defaults | 50% monthly sub-cap, 2 at once, 50 a day per organization; auto-callback on |
| Outbound caller ID | Numbers held at the dialing carrier (full attestation), registered with Trust Hub; other numbers only as verified caller IDs, with a warning |
| Operations | SLOs (99.9% of inbound calls answered by an agent or the safety net), synthetic probe calls, paging, runbooks and a status page from phase 1 (13.4) |
| Deploys | Every merge to `main` deploys to staging; production only when a person promotes a build that passed on staging (9.3; Dec 8, 2026) |
| Pilot scope | Consent records, opt-outs, the do-not-call list and callback requests held for staff are built in phase 1, before the pilot; automatic callbacks and the dialer stay in phase 2 (20.5; Dec 8, 2026) |
| Inbound notice | A fixed sentence before every organization's own greeting: "Hello, this is the automated assistant for {organization}. This call is recorded." (IN-1; Dec 8, 2026) |
| Call limit | 30 minutes on every plan, stored with the plan; the agent warns, then hangs up (IN-6, 14.3; Dec 8, 2026) |
| Do-not-call | Entries kept 1 year, for every number (L-2, 12; Dec 8, 2026) |
| Staff emails | A short email with a link after each message, booking, change or change request and each safety-net voicemail, to the members who may read calls; no caller details (10.4; Dec 8, 2026) |
| Allowance cycles | From phase 1, each managed account's next cycle opens when the last one ends, by a W1-LIM job until phase 4's `billing.closeCycle` (14.8; Dec 9, 2026) |
| Events stream order | Events are sent in order of transaction, each once every older transaction has finished, so a higher `id` can arrive before a lower one; clients reconnect from the last `id` they received and drop an `id` they already have (10.9; Dec 9, 2026) |
| Voice permissions | Ten keys: `voice.calls.manage` for handling calls; deleting a call or an appointment for good still needs `voice.calls.read` and `voice.agents.manage` (10.9; Dec 8, 2026); reading calls also reads call tasks (10.4; Dec 9, 2026) |
| Fixed texts | The inbound notice, the default greeting, the outbound opening's question and the safety net's words, in English and French as drafted, with Amazon Polly's standard voices for the safety net (IN-1, 9.1; Dec 9, 2026) |
| Voicemail playback | Staff play a safety-net voicemail from its message, through a signed link valid 5 minutes (10.4; Dec 9, 2026) |
| A refused organization key | While an organization's own OpenAI key is refused, its numbers ring on the operator's project, and move back once a re-check passes (7.5; Dec 9, 2026) |
| Database volume | A page at 80% of Postgres's volume (13.4; Dec 9, 2026) |
| Erasing a person | Before production, a step that erases a contact with their call tasks, and their name and number from their appointments (12; Dec 9, 2026) |
| Staging's kit | Staging gets a kit deployment of its own before production takes calls (6.4; Dec 9, 2026) |
| Operator access | Only super admins and people a super admin names one by one in DevResponse's own organization; no Voice sign-in from an impersonated kit session; acting for a customer, staff only stop or restrict outbound calling and only read webhooks (10.4, 12; Dec 8, 2026) |
| Text chat | Built inside Voice ([21](#21-text-chat)): instant answers from Postgres, AI answers on OpenAI Sol at first, 300 free AI replies per organization a month as a stored setting, AG-UI as the protocol. Voice and the kit are parts of allopages.com, and Voice's APIs are front-facing for it (Dec 25, 2026) |
| QR codes | A module of their own ([22](#22-qr-codes)): schema `qr`, package `modules/qr/service`, `/v1/qr` and the public `/q/{slug}`. The printed code holds Voice's own short address, so where it leads can change after printing. On every tier, and on by default behind the Voice UI's flag `qr-codes` (Dec 30, 2026) |
| Privacy defaults | `store: false` on GPT-Live; default retention per data type (12) |
| Embeddings | 1024 dimensions on every provider |
| Knowledge search | **`SearchIndex` interface (7.6).** Postgres live (full-text + pgvector, RRF); turbopuffer Ready by phase 3; Kosha Coded. Postgres holds every chunk and vector, so it is always the automatic fallback and any index can be rebuilt without re-embedding. Our own chunking and embeddings, never the services' |
| Knowledge documents | **Lifecycle and events (7.7):** five statuses with a separate stage; every `knowledge_document.*` event on the stream, webhooks for `ready`, `failed` and `deleted`. **Self-hosted extraction** (pdf.js, mammoth, tesseract.js with English and French) in a parser service with no secrets and limits on every file; Azure Document Intelligence in reserve. No antivirus until a customer requires it. **Verified deletion** across every store; backups kept 30 days; a deletion log outside the database, replayed after any restore |
| Opening | Fixed wording; a recorded clip on GPT-Live, the first message on the fallback engines |
| Countries | Canada first; US rules enforced |

---

## 19. To verify in phase 0

| Item | Why it matters |
| --- | --- |
| GPT-Live outbound through Twilio termination: codec (PCMU/PCMA or Opus), caller ID, `transport.failed` codes, whether ringing is billed | Out-A works and is costed |
| Out-B: the `X-DR-Task` header arrives in OpenAI's webhook; AMD timing | Out-B works |
| Responses vs client delegation: time from the question to the first audio of the answer | Picks the tool path (client delegation only if at least 300 ms faster at the median) |
| A recorded opening on an outbound GPT-Live call within 1.5 s of "hello" | Opening latency |
| Sideband re-attach from another runner mid-call; if not possible, Railway's deployment overlap and draining limits | Deploys (re-attach, or drain) |
| Twilio's trunk disaster recovery URL: called when every origination address fails, runs a Function, can `<Dial>` the backup number with the caller's ID and `<Record>` a voicemail; Telnyx's forwarding on failure | The safety net (IN-10) |
| `store: false` on GPT-Live: the recording download and the sideband still work | Privacy default |
| Outbound STIR/SHAKEN attestation and display through Twilio termination for numbers on Twilio and for verified caller IDs; the Canadian registration equivalent | Answer rates (11.3) |
| pg-boss on Bun | Jobs library |
| Supported output sizes of OpenAI `text-embedding-3-small`, Cohere `embed-v4` and Voyage 3.5 at 1024 dimensions | Embeddings fallback |
| turbopuffer: hybrid keyword and vector search fused server-side with RRF in one multi-query request (its documentation disagrees on this), the warm-up call, delete by document, when deleted data is physically erased (to fix in its DPA), latency from Railway's region. Kosha: the hosted service's regions and SLA, its TypeScript SDK (in preview), strong consistency on the hosted service | Search index adapters (7.6); checked before phase 3 |
| Which SIP answers make Twilio and Telnyx try the next origination address | Inbound engine failover |
| Ultravox and ElevenLabs: SIP in and out, tools with an auth header, call events, first message, transfer | Fallback engine adapters |
| Telnyx: termination with GPT-Live, verified caller ID, Call Control AMD | Fallback carrier |
| OpenAI: whether a webhook can be created by API in an organization's own project | Owner setup step |
| Twilio: a webhook signature method that doesn't need the stored auth token | Credential storage |
| Polar and Paddle: merchant-of-record tax coverage for Canada (GST/HST/QST) and the US; CAD pricing on all three; fees; Stripe billing meters with CAD prices; Paddle's charges added to a subscription | Billing provider choice and margins (14.2, 14.3); checked before phase 4 |
| Bun against the real vendors: Twilio and OpenAI REST calls, a live sideband for a full call, a 24-hour runner soak for memory growth | Confirms Bun beyond the offline test; Node 24 is the fallback if not |
| The Voice UI from `app-shared` end-to-end against the kit's database: shared session, session grant, Voice token, Voice menus by permission | The reference satellites were only build-verified, never run |
| The Voice UI synced to the kit's current head before the first screen | The September sync report found the satellites 181 commits and 1,054 files behind the kit |
| R2: whether a signed `content-length` limits a presigned PUT; whether a server-side copy keeps the checked type and `Content-Disposition`; whether deleting a key that is already gone reports success (R2 and S3) | Upload checks and deletion (7.7, 10.9) |
| Railway: whether a per-service memory limit is enforced, and whether containers run as root | The parser's limits (7.7) |
| tesseract.js on real scanned Québec documents (accents, prices like "1 299,00 $") and its speed at 300 dpi | OCR quality and the size of the OCR queue (7.7) |

---

## 20. Build plan for parallel agents

This section splits the Voice build into **work packages** that separate LLM agents can run in parallel, each on its own branch, and that merge into the main repository without conflicts. It keeps the roadmap's phases (section 17) as **releases**, meaning what is switched on in production. Inside each release, work runs in **waves**: packages in the same wave don't depend on each other's code, only on contracts frozen in an earlier wave.

The core idea is **contract first**. Wave 0 freezes every shared thing:

- the interfaces
- the database schema shared across packages
- the API document, with every endpoint stubbed
- the event names
- the permissions
- the conventions

After that, each agent owns its own folders and builds against fakes. Merging is then mostly adding files, not editing the same ones.


### 20.1 What an executing model needs pinned down

An LLM handed the design as it stands would get stuck or guess in the places below. Wave 0 settles each one before parallel work starts.

| # | Gap an executing model would hit | Where | What Wave 0 pins down |
| --- | --- | --- | --- |
| 1 | Vendor behaviour is unverified: the GPT-Live endpoints, sideband message names, failure codes, re-attach, and Twilio's disaster recovery URL. A model can't check these and would invent details | 10.2, 19 | Fakes built from the message tables in 10.2, marked *provisional*. Phase 0's recorded traffic then replaces them (task P0-2). Adapters are written against the fakes, and only the fakes change when phase 0 reports |
| 2 | The data model lists "key columns" only. `appointments`, `availability_rules` and `messages` have none | 8 | A full schema spec: every column, type, index, RLS policy and owner package (F2) |
| 3 | Types used by the interfaces aren't defined: `IncomingCall`, `SessionPlan`, `AnswerResult`, `LiveSession`, `DialTask`, `Credential`, `TextRequest`, `Mail`, `RatedLine`, `BillingEvent` | 10.6, 14.2 | All types written as TypeScript plus Zod in the contracts package (F3) |
| 4 | Tool inputs and outputs are informal | 10.3 | A Zod schema for each of the 14 tools (F3) |
| 5 | API endpoints are listed without request or response bodies, and without the permission each one needs | 10.4, 14.6 | Every `/v1` and `/v1/ops` route declared with full schemas and a scope, returning 501 until built. The API client is generated from it on day one (F4) |
| 6 | Event payloads (`call.turn`, `billing.*`…) aren't defined | 10.5, 10.9, 14.6 | One event catalog: name, payload schema, scope (organization or operator) (F3) |
| 7 | Domain code that tools call has no interface (appointments, messages, knowledge, tasks) | 10.3 | Service interfaces per domain, so the tool server and the domains are built in parallel (F3) |
| 8 | Numbers are scattered through the prose: timeouts, caps, retention, SLOs and breaker rules | 7.3, 11.2, 12, 13.4 | One `constants.ts` with a comment citing the section for each (F3) |
| 9 | The token contract between the kit and Voice is described, not specified | 6.4, 10.8, 10.9 | A JSON spec of the session grant request, the token claims, the audience and the organizations endpoint, shared by the kit and Voice agents (F3) |
| 10 | Phase 0 can change the design: the tool path, re-attach vs drain, `store: false` | 4.3, 9.3, 19 | Build the defaults (Responses delegation, drain) and leave the alternatives behind flags. No agent waits for phase 0 |
| 11 | Work spans three repositories: Voice (new), the kit, and the apps repository with the satellite | 10.9 | Separate work packages per repository, joined by the token spec from row 9 |
| 12 | Real accounts, numbers and credentials are needed and an LLM can't create them | 7, 19 | A human track (H) runs alongside, and every package runs green on fakes without them |
| 13 | This document is about 2,100 lines, and giving it all to every agent wastes context and invites drift | — | Each package lists the exact sections to read |
| 14 | Pricing still needs confirmation | 14.10 | Prices are data in `billing/catalog.json`, not code |


### 20.2 Repository layout and ownership

New repository `devresponse/devresponsevoice` (Bun workspaces). Every folder has exactly one owning work package. An agent writes only inside the folders it owns.

```
devresponsevoice/
  AGENTS.md, CLAUDE.md           F1   rules every agent follows (20.3); CLAUDE.md only imports AGENTS.md
  STATUS.md                      integrator  the status board (20.8)
  package.json, bun.lock         F1   workspace root (see the dependency rule in 20.3.2)
  apps/server/                   F4   entry point; the role flag picks edge, runner or parser; discovers routes, jobs and consumers
  db/                            F2   the database by module: migrations (one baseline per module), apply.sh, README (db/README.md)
  packages/                           shared code only; every module may use it
    core/                        F2   config, env schema discovery, errors (problem+json), IDs, logger, OpenTelemetry
    db/                          F2   Kysely, module transactions (withOrg, withPlatform, inModule), outbox, migration runner, test harness
    contracts/                   F3   every interface, type, Zod schema, event catalog, constants, fakes and contract suites
    api-kit/                     F4   Hono app factory, auth (kit JWT), scopes, act-as, rate limits, idempotency, ETags, OpenAPI stubs
    jobs/                        F5   pg-boss wrapper, job discovery, the event relay (consumers, cursors, retries, dead letters)
    connector/                   W2-MCP   the connectors that run Voice from Claude, over /v1 and /v1/ops (10.11)
    adapters/<name>/             one package per adapter, owned by the package that builds it; code several adapters share is a package there too (20.5 W1-SUPB)
    api-client/                  generated by CI from /v1/openapi.json (no agent edits it)
    cli/                         W5-CLI
  modules/                            one folder per database module (db/README.md); each holds that module's packages
    core/org-api/                W1-API   org, agents, numbers, contacts (core.contact.* events), usage, audit, me, dashboard; ops basics; kit org sync; org purge
    core/uploads/                W1-UPL
    calls/setup/                 W1-SETUP call setup and call token
    calls/runner/                W1-RUN   leases, sideband, transcripts, commands, drain
    calls/tools/                 W1-TOOLS MCP and HTTPS tool server
    calls/safety-net/            W1-SAFE  Twilio Function, map sync, voicemail import
    calls/history/               W1-API   call history: list, detail, recording, archive, delete (calls.call.deleted.v1); recording and retention purges; /v1/ops/calls and hang-up
    calls/messages/              W1-APPT  messages (callbacks, safety-net voicemails, chat hand-offs), caller verification, voicemail email, message retention
    calls/rules/                 W2-RULES
    calls/consent/               W2-CONS
    calls/tasks/                 W2-TASK
    calls/dialer/                W2-DIAL
    calls/voicemail/             W2-VM
    calls/caller-id/             W2-CID
    calls/campaigns/             W5-CAMP
    chat/service/                W2-CHAT  text chat: widgets, conversations, answers, the public chat API (21)
    chat/widget/                 W2-CHAT  the loader and the panel a website shows
    qr/service/                  W2-QR    QR codes: the codes and how they are printed, the redirect behind /q/{slug}, scan counts, /v1/qr (22)
    sms/service/                 W2-SMS   text messages: threads, texts in and out, STOP list, carrier sms webhooks from call setup, inbox replies, /v1/sms, retention
    email/service/               W2-EMAIL email channel with contacts: mailboxes, threads, mail in object storage, inbound webhook, bounces and suppressions, inbox replies, retention
    inbox/service/               W2-INBOX the unified inbox: a read model built from every channel's events, /v1/inbox, replies handed to the channels
    appointments/service/        W1-APPT  service catalogue (/v1/services), availability, appointments, changes, staff email after a call
    knowledge/service/           W1-KNOW  facts (hours, closures, FAQs; a searchable copy of services), documents (lifecycle, deletion), search, index outbox (and adapters/search-postgres)
    knowledge/parser/            W1-PARSE parser service: file checks, ZIP and XML preflight, extraction, OCR, limits
    billing/service/             W4-BILL  limits and managed plans (W1-LIM, phase 1), catalog, credits, tiers, trials, promo codes, orders and payments (billing-design.md)
    ops/failover/                W1-FAIL
    ops/credentials/             W1-CRED
    ops/observability/           W1-OPS   SLOs, probes, alerts as code
    ops/drills/                  W3-DRILL
    webhooks/service/            W1-EVT   the public event log, SSE stream, outgoing webhooks
  infra/                         W1-INFRA, W3-AWS
  phase0/                        P0-1 the phase 0 scripts (section 19) and the traffic recorder
  docs/runbooks/                 W1-OPS (index); each package adds its own runbook file
  docs/design/                   integrator  this design, its research and test evidence; changes need Yuri's approval
  docs/briefs/                   integrator  filled-in briefs for work packages (20.8)
```

The Voice UI lives in `devresponse/devresponseapps` (a new `app-voice` built from `app-shared`). The kit changes live in `devresponse/devresponsekit`. Each repository has its own packages and branches.


### 20.3 Merge rules (how parallel work merges cleanly)

#### 20.3.1 The rules every agent follows (`AGENTS.md`)

1. **Write only in your folders.** Need a change elsewhere? Open a contract change request (20.3.3) instead of editing it.
2. **Contracts are read-only.** Import from `@devresponse/voice-contracts`. Never copy or redefine a type.
3. **Build against fakes.** Every vendor and every other domain is reached through its interface. The fakes and contract suites in `contracts/` are the test doubles.
4. **Self-register; never edit a central list.** Routes, jobs, migrations, environment variables, permissions in use and runbooks are discovered from conventional files in each package:
   - `routes.ts` exports an `OpenAPIHono`
   - `jobs.ts` exports job definitions
   - `consumers.ts` exports the module events the package applies (`defineConsumer`)
   - `env.ts` exports a Zod schema
   - `runbook.md`

   `apps/server` loads them by scanning the workspace, so two packages never touch the same file.
5. **Migrations live in `db/migrations/`, named `<UTC timestamp>_<module>_<what>.sql`** (db/README.md). The runner applies them in name order. A module's packages change only their module's schema; another module's tables are reached through its API or its events, and `core` is read by every module but written only by core's packages.
6. **Never commit generated files:** `openapi.json`, `api-client/` or `bun.lock` changes made only by regeneration. CI regenerates them on `main` after each merge (20.3.2).
7. **Definition of done** (all required):
   - unit tests and the contract suites pass on Bun **and** Node 24
   - lint passes: no `Bun.*`, import boundaries, no Voice database code in UI or CLI
   - every route you own is implemented (no 501 left)
   - the OpenAPI diff shows no breaking change
   - a `README.md` and `runbook.md` exist in your package
   - no TODOs without an issue link
8. **Small pull requests.** Rebase on `main` at least daily. One work package can merge in several pull requests.
9. **Ask, don't guess.** When the design doesn't answer something, add an entry to `QUESTIONS.md` in your package, take the most conservative reading, and mark it in the pull request.

#### 20.3.2 Shared files and who changes them

| Shared thing | How conflicts are avoided |
| --- | --- |
| Dependencies | A package declares its dependencies in its own `package.json`. `bun.lock` is regenerated by the merge bot after each merge; agents don't commit lock-file changes |
| OpenAPI document and API client | Frozen in F4 with every route stubbed. Agents implement handlers behind the declared schemas. CI regenerates both and fails a pull request whose diff is breaking |
| Shared schema (`orgs`, `calls`, `events` and the other tables several packages use) | Created once in F2. Later changes go through a change request |
| Event catalog, permissions, constants, interfaces | In `contracts/`, frozen in F3. Changed only by change request |
| `apps/server` | Owned by F4. Discovery means no package needs to edit it |

#### 20.3.3 Contract change requests

- An agent that needs a contract change opens a pull request touching **only** `contracts/` (or the shared schema), with the reason.
- The integrator (20.3.4) reviews it the same day. If accepted, it merges first, and all agents rebase.
- Additive changes, like a new optional field or a new event, are accepted by default.
- Breaking changes need the integrator's sign-off, plus a list of affected packages, whose owners are told.

#### 20.3.4 Roles

| Role | Who | Does |
| --- | --- | --- |
| Builder agents | One LLM per work package | Build, test, open pull requests in their own folders |
| Integrator | One LLM, or a person | Owns `contracts/`, `apps/server`, the shared schema and change requests; merges in dependency order; runs the wave's end-to-end checks; keeps the status board (20.8) |
| Reviewer | A second LLM (fresh context) | Reviews each pull request against its package card and the cited design sections, before the human |
| Human (Yuri) | Person | Accounts and credentials, phase 0 calls, approves each wave's merge, staging drills, pilot |

#### 20.3.5 Merging at the end vs as you go

Packages can be built in isolation and merged at the end of each wave. Ownership plus frozen contracts make that safe. Merging as soon as each package is green is still better, because the integration test then finds a mismatch while its author still has the context. Either way, **no wave starts until the previous wave's integration check passes** (20.7).


### 20.4 Waves at a glance

```mermaid
flowchart LR
  W0["Wave 0<br/>Foundation<br/>F1–F5 · 1→3 agents"] --> W1["Wave 1<br/>Inbound (release 1)<br/>~20 packages"]
  H["Human track H<br/>accounts · phase 0 calls"] -.-> W1
  P0["P0 scripts"] -.-> H
  W1 --> I1{{"Check 1<br/>inbound end to end on fakes"}}
  I1 --> W2["Wave 2<br/>Outbound (release 2)<br/>7 packages"]
  I1 --> W3["Wave 3<br/>Fallbacks (release 3)<br/>7 packages"]
  W2 --> I2{{"Check 2"}}
  W3 --> I3{{"Check 3"}}
  I2 & I3 --> W4["Wave 4<br/>Billing (release 4)<br/>7 packages"]
  W4 --> I4{{"Check 4"}} --> W5["Wave 5<br/>API, screens, campaigns<br/>5 packages"]
  W5 --> I5{{"Check 5"}} --> W6["Wave 6<br/>Hardening<br/>3 packages"]
```

Waves 2 and 3 can run at the same time, because outbound and the fallback adapters touch different folders. The fallback **adapters** (W3-UV, W3-EL, W3-TX, W3-TPUF, W3-KOSHA) only need contracts, so if agents are free they can start during Wave 1. They are switched on only in release 3.

| Release (design phase) | Waves | Agents at peak | Gate to production |
| --- | --- | --- | --- |
| 1. Inbound | 0, 1 | ~20 | Phase 0 results folded into the fakes; WAL-G restore drill; load test and soak; pilot of 2–3 organizations |
| 2. Outbound | 2 | 7 | 100 team calls across both routes |
| 3. Fallbacks | 3 | 7 | Ultravox, Telnyx and turbopuffer Ready; restore drill into AWS |
| 4. Billing | 4 | 7 | First paid subscription on Polar; ledger matches invoices |
| 5. API, screens, campaigns | 5 | 5 | Campaign pacing proven on staging |
| 6. Hardening | 6 | 3 | Load and failure drills pass |


### 20.5 Work packages

Each card gives the package's ID and title, the design sections to read, what it owns, what it depends on (only contracts unless stated), its size from section 15, and when it is done. "Read" lists **only** the sections the agent needs, plus `AGENTS.md`.

#### Wave 0: Foundation

F1 goes first, alone. Then F2, F3 and F4 run in parallel, and F5 follows. Nothing in Wave 1 starts until Wave 0 is merged.

| ID | Package | Read | Owns | Builds | Done when |
| --- | --- | --- | --- | --- | --- |
| **F1** | Repository and toolchain | 5, 10.8, 16 | root, `AGENTS.md`, CI | Bun workspaces, tsconfig, lint (Biome plus custom rules: no `Bun.*`, import boundaries, no raw HTML in UI), CI matrix (Bun and Node 24, Postgres 18 with pgvector service), merge bot that regenerates the lock file, OpenAPI document and client, the Dockerfile with `edge`, `runner` and `modules/knowledge/parser` roles (English and French OCR data built in), `AGENTS.md` from 20.3 | An empty service builds and starts in every role on both runtimes; CI green |
| **F2** | Core and database | 4.4, 6.4, 8, 12 | `core/`, `db/` | Config with env schema discovery; problem+json errors; prefixed IDs; logger and OpenTelemetry; Kysely; the migration runner with per-package discovery; RLS helpers (`withOrg(tx, orgId)`, roles); test harness with a fresh database per test file; **the full schema spec** for every table in section 8 and 14.7, with owners; and the migrations for the **shared tables**: `orgs`, `agents`, `phone_numbers`, `trunks`, `contacts`, `calls`, `call_attempt_legs`, `call_turns`, `call_state`, `call_commands`, `usage`, `modules/webhooks/service`, `audit_log`, `vendor_bindings`, `vendor_health`, `deletions` | An RLS test proves one organization can't read another's rows; the schema spec is reviewed by the integrator |
| **F3** | Contracts | 6.3, 7, 10.1–10.6, 10.9, 11.2, 13.4, 14.2, 14.4 | `contracts/` | Every interface in 10.6 and 14.2, plus every type they use; domain service interfaces (appointments, messages, knowledge, tasks, consent, billing limits); Zod schemas for the 14 tools; the event catalog (all names in 10.5, 10.9 and 14.6, with payloads); the document statuses, stages and error codes (7.7); the permission catalog (`voice.*`) with the scope for each route group; `constants.ts`; the kit token spec (claims, audience, session grant, organizations endpoint); **fakes** for every vendor interface (provisional, from 10.2) and a **contract suite** per interface | Each fake passes its own contract suite; every type compiles with no `any` |
| **F4** | API skeleton | 10.4, 10.8, 10.9, 14.6 | `apps/server`, `api-kit/` | Hono app factory with `@hono/zod-openapi`; discovery of routes, jobs, migrations and env; kit JWT verification against JWKS (keeps last-known keys), scopes, `DR-Act-As`, rate limits with `RateLimit` headers, `Idempotency-Key`, ETag and If-Match, cursor paging; **every `/v1` and `/v1/ops` route declared with full schemas and scopes, returning 501**; the startup check against undeclared routes; the scope test over all routes; the OpenAPI diff in CI | `/v1/openapi.json` covers every endpoint in 10.4 and 14.6; the generated client compiles |
| **F5** | Jobs and adapter lookup | 4.4, 6.2, 7.2 | `jobs/` | pg-boss wrapper (retries, backoff, cron, singleton jobs, dead letters, metrics); job discovery; the event relay, which reads each module's outbox in commit order (rows below the snapshot's xmin, by transaction ID), keeps a cursor per consumer, retries a failing event from 2 seconds doubling to 5 minutes and sets it aside as a dead letter after 10 tries, for an operator to replay or discard, and wakes on NOTIFY `voice_outbox` with a 5-second fallback; `adapterFor()` reading `vendor_bindings` with a 5-second cache (breakers come in W1-FAIL) | A sample job runs on both runtimes; switching a binding reaches every process within 5 seconds |

#### Parallel from day one (not code in the Voice repository)

| ID | Package | Who | Does |
| --- | --- | --- | --- |
| **P0-1** | Phase 0 scripts | LLM | One script per row of section 19, plus a traffic recorder that saves every webhook and sideband message as fixtures for the fakes |
| **P0-2** | Phase 0 calls and fixtures | Human runs, LLM folds in | Run P0-1 with real accounts; the integrator updates the fakes in `contracts/` from the recordings. Adapters that pass the updated suites are done; those that fail get a fix task |
| **H1** | Accounts and credentials | Human | Isolated OpenAI project; Twilio trunk and test numbers; Resend, and SES or Postmark; Anthropic; R2 and S3; AWS KMS key with imported material; Railway projects; paging tool and status page. Later: Ultravox, ElevenLabs, Telnyx and turbopuffer (before Wave 3); Polar, Stripe and Paddle applications (during Wave 2) |
| **H2** | Decisions still open | Human | Prices and grace period (14.10), before Wave 4 |

#### Wave 1: Inbound (release 1)

All packages start together once Wave 0 is merged. Dependencies listed are on **contracts only** unless stated.

| ID | Package | Read | Owns | Builds | Size | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| **W1-OA** | GPT-Live engine adapter | 4.1, 9.1, 9.3, 10.2, 19 | `adapters/engine-gptlive` | `VoiceEngine` for GPT-Live: webhook verify, accept with `store: false`, reject, hang up, refer, recording, sideband client, `placeCall` (used in Wave 2), a re-attach attempt | ~700 | Passes the VoiceEngine contract suite against the fake; recorded phase 0 traffic replays cleanly |
| **W1-TW** | Twilio carrier adapter | 7.1, 7.5, 9.1, 10.2, 11.3 | `adapters/carrier-twilio` | `Carrier` for Twilio: trunks with origination order and the disaster recovery URL; numbers; SMS, only through the account that holds the number; webhook signatures; Calls with AMD (used in Wave 2); verified caller IDs | ~600 | Contract suite green; trunk changes are idempotent |
| **W1-SUPA** | Email and LLM adapters | 7.1 | `adapters/email-resend`, `email-ses`, `email-postmark`, `llm-openai`, `llm-anthropic` | `Mailer` × 3, `TextModel` × 2 | ~200 | Contract suites green; automatic failover between each pair works with the fakes |
| **W1-SUPB** | Embeddings and storage adapters | 7.1, 7.7 (deletion), 10.9 (uploads) | `adapters/embed-openai`, `embed-cohere`, `embed-voyage`, `embed-http`, `storage-r2`, `storage-s3`, `s3-api` | `Embedder` × 3 at 1024 dimensions; `BlobStore` × 2 with signed GET and PUT, head, copy, listing, and prefix deletes that report per-key errors; the code they share, in `embed-http` (requests, failures and batches for the embedders) and `s3-api` (the S3 API client both stores use, with its test fake), which any adapter may import (Dec 9, 2026) | ~250 | Contract suites green |
| **W1-FAIL** | Failover mechanism | 7.2, 7.3, 7.4, 13.1 | `modules/ops/failover/` | `withFailover`, breakers per adapter and account (rate rule, minimum volume, three failed probes in a row on the platform's account, 429s treated as capacity), the capacity check before switching, automatic switch, an organization's own carrier account that can't be used passing through without a fallback, `/v1/ops/vendors/*`, `vendor.*` events | ~750 with probes | Every rule in 7.3 has a test; one organization's failing account never moves the platform binding |
| **W1-CRED** | Organization credentials | 7.5, 12 | `modules/ops/credentials/`, `adapters/kms-aws` (with a local fake) | Envelope encryption with KMS wrapping and a data-key cache; `credentialFor`, with no fallback for an organization's own carrier account (7.5 "Resolution"); cache with `NOTIFY credentials_changed`; validate on save and daily; `/v1/credentials*`; `/v1/ops/credentials*`; owner emails | ~1,000 | The test list in section 16 ("Credentials") passes |
| **W1-EVT** | Events and webhooks | 8 (`modules/webhooks/service`), 10.5, 10.9 (events stream) | `modules/webhooks/service/` | `emit(tx, event)`; the safe-horizon reader; one wake-up `NOTIFY` per transaction plus 1-second polling; `GET /v1/events/stream` and the ops stream; outgoing webhooks with Standard Webhooks signatures, 72-hour retries and a payload copy per delivery | ~500 | Out-of-order commit test passes; one organization never sees another's events; replay from `Last-Event-ID` |
| **W1-UPL** | Uploads | 7.7 (file checks), 10.9 (signed uploads), 12 | `modules/core/uploads/` | `POST /v1/uploads`; `…/complete` with the real size and first-bytes check and the copy to the final key; cleanup of unfinished and never-attached uploads | ~300 | The upload tests in section 16 pass |
| **W1-KNOW** | Facts and knowledge | 4.4, 7.6, 7.7, 10.3 (`searchKnowledge`), 10.4 (facts, knowledge), 10.6 (`SearchIndex`, `DocumentExtractor`) | `modules/knowledge/service/`, `adapters/search-postgres` | Facts endpoints; documents from `upload_id` with the lifecycle and `knowledge_document.*` events; processing jobs that call the parser, and the OCR queue; chunking and embedding jobs; the Postgres `SearchIndex` adapter (full-text + pgvector, RRF in SQL); the index outbox (coalesced per document), generations and drift job, with the storage reconciler; the verified deletion workflow, the deletion log and `GET /v1/deletions/{id}`; `searchKnowledge` with its timeout and Postgres fallback; a searchable copy of the services, from `appointments.service.*.v1`; warm-up at call start; re-embed on embeddings switch; the `KnowledgeService` | ~1,500 | Search returns at most 380 tokens; keyword-only search works while embeddings are switched; the `SearchIndex` contract suite passes for Postgres; the document lifecycle and deletion tests in section 16 pass |
| **W1-PARSE** | Parser service | 4.5, 7.7, 12, 16 (hostile files, extraction quality) | `modules/knowledge/parser/` | The `modules/knowledge/parser` role: a private endpoint taking one file; type checks from the bytes; the ZIP and XML preflight; PDF text with unpdf and scanned-page detection with pdf-inspector; DOCX with mammoth and turndown, plus headers and footers; OCR of flagged pages with tesseract.js; text normalization; each file in a child process (`node:child_process`) with an empty environment, a `SIGKILL` timer, a memory watchdog and an output cap; the `local` `DocumentExtractor`; greeting audio conversion | ~800 | The hostile-file corpus fails cleanly within its limits on Bun and Node 24; the extraction corpus passes; the parser's environment holds no secret |
| **W1-APPT** | Appointments, messages, verification | 2.1, 7.5 ("Resolution"), 10.3, 10.4, 10.5 | `modules/appointments/service/`, `modules/calls/messages/` | The service catalogue and `/v1/services` (moved from W1-KNOW; `appointments.service.*.v1` events, which knowledge copies for search); availability rules, `findOpenings`, booking, reschedule and cancel; changes that wait for the staff, with `change_requests` and `appointment.change_requested`; in `modules/calls/messages` (calls tables): messages (callback requests creating tasks through the TaskService interface; a safety-net voicemail is its own message; chat hand-offs listed through the chat module), PIN and texted-code verification, texting only through the carrier and account that hold the organization's number; the staff emails (10.4); endpoints | ~900 | Time zone and DST tests; the services pass their interface tests |
| **W1-SETUP** | Call setup and call token | 6.2, 6.3, 7.5, 9.1, 14.3 ("Call limit"), 14.5, IN-1, IN-7, IN-10 | `modules/calls/setup/` | Webhook handlers in 10.1; number → organization; block, minutes and hours checks; 503 for out-of-minutes and suspended; Out-B recognition by task header; HS256 call token with two keys; call row; accept with the session plan, which carries the fixed inbound notice (IN-1) and the plan's call limit (14.3) | ~600 | Every reject path tested; call setup p95 under 300 ms in a local benchmark |
| **W1-RUN** | Call runner | 6.2, 9.1, 9.3, 10.2 (sideband) | `modules/calls/runner/` | Leases with epochs; sweeper; sideband handling; transcript turns; greeting nudge; silence, goodbye and limit hang-ups; keypad PIN; commands from tools (transfer, end); usage; record finish; **drain mode** for deploys. Timings (Dec 29, 2026): ring 90 s, vendor calls 5 s, delegations 20 s, retry backoff 1 to 30 s, at most 8 transactions open per runner | ~1,400 | Crash takeover within 10 s; drain keeps calls to the end; works against the GPT-Live fake; a call left with no runner ends `engine_failed` within 2 minutes (`calls.orphan_sweep`) |
| **W1-TOOLS** | Tool server | 6.3, 10.3 | `modules/calls/tools/` | `/mcp` (a new server and transport per request) and `/tools/{name}`; token check; one transaction per tool as the organization; the 14 tools calling domain service interfaces | ~600 | Each tool tested with service fakes; reading another organization's data fails |
| **W1-API** | Organization and operator API | 6.4, 10.4, 10.8 | `modules/core/org-api/`, `modules/calls/history/` | `/v1/me`, `/v1/org` (including backup number, safety-net mode, retention, written to `calls.org_settings`; no outbound setting changed under `DR-Act-As`), agents, numbers, contacts (with `core.contact.*` events that calls and chat follow), usage, audit; in `modules/calls/history`: calls (list, detail, recording URL, archive, delete with `calls.call.deleted.v1`), the recording and retention purges; `/v1/ops/orgs`, jobs, calls, health; kit organization sync (fails safe); people lookup cache; retention purge job; the keeper that points an organization's trunks at the operator's project while its OpenAI key is `invalid` (7.5); before production, the step that erases a person (12) (Dec 9, 2026) | ~900 | No 501 left in its routes; org sync never suspends on an error |
| **W1-LIM** | Managed plans and limits | 14.1, 14.3 ("Call limit"), 14.4 ("What counts"), 14.5 | Part of W4-BILL's billing package since Dec 30, 2026 | `billing_accounts` and `billing_periods` for managed plans, with each account's call limit; counters from usage; the inbound and outbound checks; 5-minute outbound reservations (used in Wave 2); wrap-up warning; allowance events and emails; a job that opens each account's next cycle once the current one has ended (`BillingLimits.rollCycle`), until W4-RATE's cycle close does it (14.8; Dec 9, 2026); `/v1/ops/billing/accounts/{org}/managed` | ~400 | Rating-rule tests in section 16 that apply to counters pass |
| **W1-SAFE** | Safety net | 9.1 (safety net), IN-10, 7.1 | `modules/calls/safety-net/` | The Twilio Function (forward, message, voicemail); the number map pushed to Twilio Sync; the voicemail import job creating messages; `GET /v1/messages/{id}/recording`, which plays a voicemail (Dec 9, 2026) | ~300 | Works with the Voice service stopped (in a Twilio test environment or its fake) |
| **W1-OPS** | Observability and probes | 13.4, 16 | `modules/ops/observability/`, `docs/runbooks/` index | OpenTelemetry setup; SLO metrics; synthetic probe calls through the adapters; `/v1/ops/probes`, `/v1/ops/slos`; alert rules as code; runbook template and index; the page at 80% of the database volume (13.4; Dec 9, 2026) | ~400 | Each SLO in 13.4 is measured; three failed probes in a row open the breaker in W1-FAIL's tests |
| **W1-INFRA** | Infrastructure | 4.4, 5, 7.1, 7.7, 9.3, NF-17 | `infra/` | Railway configuration for edge, runner and the parser (no secrets, private network only), in two environments: every merge to `main` deploys to staging, and production takes only a build a person promotes from staging, in one step (9.3); Postgres 18 image with pgvector and WAL-G to R2, kept 30 days; the deletion-log bucket; an R2 lifecycle rule on the staging prefix; the point-in-time restore script and runbook, with the deletion replay; octoDNS zone; the database volume's report every 10 minutes (13.4; Dec 9, 2026) | ~450 | A restore drill on staging recovers to a chosen minute and replays the deletions logged after it; a merge deploys to staging and never to production |
| **W1-KIT** | Kit changes (kit repository) | 10.9 (kit changes), 6.4, 12 ("Operator access") | `devresponsekit` branch | Voice resource and audience; session grant, refusing impersonated sessions; the ten `voice.*` permissions with translations, the operator keys given only by a super admin; `GET /api/v1/organizations/{id}` with owners, billing managers and call readers | ~550–750 | Tokens match the F3 token spec; the kit's own tests pass |
| **W1-UI** | Voice UI shell and first screens (apps repository) | 10.8, 10.9, 16 (Voice UI) | `devresponseapps/app-voice` | `app-voice` from `app-shared`, synced to the kit's head; token exchange and refresh; the generated client; the SSE hook invalidating TanStack Query; screens: live calls, call detail with transcript, messages, knowledge with uploads, document status and the extracted text, agent settings, organization settings (backup number, retention), credentials, operator vendors and failover | ~2,500 | The end-to-end sign-in test in section 16 passes against W1-KIT on staging; lint proves only the API client is imported |

**Start any time after Wave 0** (pure code, no dependencies): **W2-RULES** (below) and the fallback adapters **W3-UV, W3-EL, W3-TX, W3-TPUF and W3-KOSHA**.

**Start with Wave 1, for the pilot:** **W2-CONS** in full, and the held-callback half of **W2-TASK** (below): `call_tasks`, the `TaskService` that `takeMessage` creates callbacks through, and the staff's view of them. Until outbound is released, every callback is held for the staff (`staff_will_call`). Pilot callers ask for callbacks and say "stop calling me" from the first day, and an opt-out given in the pilot must still count when outbound starts. Scheduling, retries, expiry, auto-callback, booking reminders and the dialer stay in Wave 2.

#### Wave 2: Outbound (release 2)

| ID | Package | Read | Owns | Builds | Size | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| **W2-RULES** | Rules engine | 2.3, 11.1, 11.2 | `modules/calls/rules/` | Pure `mayCall(task, contact, org, now, counters)` | ~350 | Table tests for every reason, time zone, DST and holiday, selling and not selling |
| **W2-CONS** | Consent and do-not-call (starts with Wave 1) | 2.3, 8, 11.3 (opt-out) | `modules/calls/consent/` | `consents` (append-only), `do_not_call` with HMAC, `dncl_scrubs`; endpoints; the `recordPreference` service; in-call opt-out; from Wave 2, the purge of consent records no longer in use (12; Dec 9, 2026) | ~300 | Do-not-call survives contact deletion; HMAC key rotation tested |
| **W2-TASK** | Call tasks (held callbacks start with Wave 1) | 2.2, 10.4 (call tasks) | `modules/calls/tasks/` | `call_tasks`; held callbacks for the staff, in Wave 1; scheduling, retries, expiry; auto-callback; booking reminders; endpoints; the `TaskService`; from Wave 2, the nightly purge of closed tasks (12; Dec 9, 2026) | ~350 | Retry spacing and expiry tests; in Wave 1, a callback asked for on a call is stored, held for the staff and listed |
| **W2-DIAL** | Dialer and routes | 4.2, 9.2, 11.2 (caps) | `modules/calls/dialer/` | Claims due tasks; runs `mayCall`; leaves an organization's tasks waiting while its own carrier account can't be used (7.5); reserves minutes; route list; Out-A and Out-B routes; failover only before ringing; per-trunk pacing; outcomes | ~600 | Each failure class injected at each leg; no phone rung twice |
| **W2-VM** | Opening and voicemail | 9.2 (opening), 11.3 | `modules/calls/voicemail/` | Our voicemail detector for Out-A (speech length, greeting phrases, beep); the recorded opening clip; the generic voicemail message | ~300 | Precision and recall on the labelled greeting set |
| **W2-CID** | Caller ID and reputation | 11.3 | `modules/calls/caller-id/` | Caller ID rules and warnings; Trust Hub registration calls; answer rate per number with an alert | ~200 | A number at another carrier is refused or warned, as specified |
| **W2-CHAT** | Text chat (Dec 25, 2026; needs no other Wave 2 package) | 7.6, 10.4, 12, 21 | `modules/chat/service/`, `modules/chat/widget/` | Section 21, step by step: instant answers, AI answers, actions and team replies, messaging apps | ~4,900 | A visitor on an allowed website gets an instant answer and a streamed AI answer from the organization's own facts; an organization over its allowance still gets instant answers; one organization can't read another's conversations |
| **W2-QR** | QR codes (Dec 30, 2026; needs no other Wave 2 package) | 10.4, 10.8, 10.11, 22 | `modules/qr/service/` | Section 22: the schema `qr`, `/v1/qr` codes and settings, `GET /q/{slug}`, scans counted per day; the screens and the printed signs in `app-voice` | ~700 | A scan opens the website or the public business page the code leads to now; a change reaches a code that is printed already; a code that is off, deleted or of a suspended organization shows one page; one organization can't read another's codes |
| **W2-SMS** | Text messages (Dec 29, 2026) | 7.7, 10.1 (`sms`), 10.4, 11.3 ("Opt-out"), 14.4, 14.5 | `modules/sms/service/` | `SmsService` (send, canSend, carrierEvent); texts in `sms.threads` and `sms.messages` with contacts linked phone-first; the STOP list and consent withdrawal; forward-only statuses with segments counted; the `sms.send` job; verification codes sent at once and stored masked; consumers `sms_contacts` and `sms_inbox_replies`; `GET /v1/sms/threads` and `/v1/sms/threads/{id}/messages`; the `sms.retention` job | ~2,000 | A text to an organization's number shows in its thread, linked to the contact; STOP blocks every later text from that business number and withdraws consent; a queued reply goes through the carrier and account that hold the number and never another; one organization can't read another's texts |
| **W2-EMAIL** | Email channel with contacts (Dec 29, 2026) | 7.6, 10.4, 10.6, 12 | `modules/email/service/` | `EmailService` (send in the caller's transaction, job `email.send` through `withFailover('email')` with suppressions); `POST /hooks/email/{routeToken}` for mail, bounces and complaints; `/v1/email` mailboxes, threads and bodies; consumers `email_contacts` and `email_inbox_replies`; nightly `email.retention`. Staff notices stay on the Mailer directly | ~2,400 | A contact's mail joins its thread and reaches the inbox as events; an inbox reply goes out once from the organization's mailbox and threads in the contact's mail client; a suppressed address gets no mail; one organization can't read another's mail |
| **W2-INBOX** | Unified inbox (Dec 29, 2026) | 10.4, db/README "The inbox" | `modules/inbox/service/` | Projection consumers for calls, chat, sms, email and contacts; `/v1/inbox` conversations, items, notes, replies, read state, labels and saved views; events `inbox.conversation.updated/closed`, `inbox.reply.requested`, `inbox.note.created`; jobs `inbox.unsnooze`, `inbox.partitions`, `inbox.rebuild`; the `chat_inbox_replies` and `calls_inbox_closed` consumers | ~3,000 | Every channel's events project once in any order; routes and organization isolation tested; a closed conversation marks its waiting messages handled |
| **W2-MCP** | Connectors for Claude (Dec 26, 2026; needs no other Wave 2 package) | 10.4, 10.9, 10.11 | `connector/` | The two MCP servers, the sign-in through the kit, and the tools over every operation | ~2,300 | The official MCP client signs in and calls every action of every tool against the assembled server; a role without a permission can't use it; nothing that can't be taken back runs without the preview's code; no tool takes or shows a secret |
| **W2-UI** | Outbound screens | 10.4 (outbound), 11 | `app-voice` outbound screens | Callbacks, tasks, consents, do-not-call, outbound settings | ~800 | End-to-end on staging |

#### Wave 3: Fallbacks (release 3)

| ID | Package | Read | Owns | Builds | Size | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| **W3-UV** | Ultravox adapter and routes | 4.1, 4.2, 10.1, 10.2 | `adapters/engine-ultravox` | `VoiceEngine` for Ultravox; routes `A-uv-*`; `prepare` | ~800 | Contract suite; a full-peak load test before it is marked Ready |
| **W3-EL** | ElevenLabs adapter (Coded) | 4.1, 10.1, 10.2 | `adapters/engine-elevenlabs` | `VoiceEngine` for ElevenLabs; routes `A-el-*` | ~700 | Contract suite only; not made Ready |
| **W3-TPUF** | turbopuffer search adapter | 7.6, 10.6, 12, 16 | `adapters/search-turbopuffer` | `SearchIndex` for turbopuffer: a namespace per organization and generation, hybrid query with RRF, deletes by document, warm-up, backfill support | ~250 | Contract suite on the fake and nightly on a sandbox; recall at 8 within 2 points of Postgres; a staging backfill verified |
| **W3-KOSHA** | Kosha search adapter (Coded) | 7.6, 10.6, 16 | `adapters/search-kosha` | `SearchIndex` for Kosha over its HTTP API, for the hosted service or our own deployment | ~250 | Contract suite on the fake and against a local Kosha container |
| **W3-TX** | Telnyx carrier | 7.1, 10.1, 10.2, IN-10 | `adapters/carrier-telnyx` | `Carrier` for Telnyx; texts only from numbers Telnyx holds; Call Control AMD; forwarding on failure for the safety net | ~800 | Contract suite; SMS and outbound drill on staging |
| **W3-AWS** | AWS fallback host | 7.1, 13.1 | `infra/aws`, `infra/dns-2` | Terraform for the same images; a WAL-G copy to a second provider, kept 30 days, with the deletion log; restore drill into AWS; second DNS provider | ~400 | Timed restore within 2–4 hours |
| **W3-DRILL** | Drills | 7.3, 10.7, 16 | `modules/ops/drills/` | `drv ops drill` scenarios and the monthly staging drill automation, including the safety-net drill | ~300 | Every scenario in section 16 runs from one command |

#### Wave 4: Billing (release 4)

| ID | Package | Read | Owns | Builds | Size | Done when |
| --- | --- | --- | --- | --- | --- | --- |
| **W4-BILL** | Billing service | [Billing design](billing-design.md) | `modules/billing/service` | The catalog and its rates; credit lots, holds and the ledger; entitlements per tier; trials, promo codes and gifts; orders, subscriptions and payment messages; `/v1/billing/*`, `/v1/ops/billing/*`; the nightly check | ~5,000 | Concurrent uses never overspend, and balances match their rows after forced crashes |
| **W4-STRIPE** | Stripe adapter (live) | [Billing design](billing-design.md), 6 | `adapters/billing-stripe` | `BillingProvider` for Stripe | ~600 | Contract suite; test cards |
| **W4-ANET** | Authorize.net adapter (Coded) | [Billing design](billing-design.md), 6 | `adapters/billing-authorizenet` | `BillingProvider` for Authorize.net: saved cards, with our own renewals | ~600 | Contract suite |
| **W4-UI** | Plan and billing screens | 14.6 | `app-voice` billing screens | Plan and billing, credit history, locked features, invoices; operator accounts, gifts, promo campaigns, margins | ~1,500 | End-to-end on staging with Stripe's test mode |

#### Wave 5: API, screens and campaigns (release 5)

| ID | Package | Read | Owns | Builds | Done when |
| --- | --- | --- | --- | --- | --- |
| **W5-CAMP** | Campaigns | 2.2, 2.3, 10.4 (campaigns), 11 | `modules/calls/campaigns/` | Campaigns, consent import, DNCL scrub, pacing per trunk, results | Selling without a fresh scrub is refused |
| **W5-CLI** | `drv` CLI | 10.7 | `cli/` | All commands on the generated client, signing in with a kit API key | Every command has a test against a stub server |
| **W5-UI** | Remaining screens | 10.4 | `app-voice` | Contacts, appointments, campaigns, webhooks, audit, operator screens | No endpoint without a screen where the design calls for one |
| **W5-API** | Remaining endpoints | 10.4 | Whatever 501s remain, assigned by the integrator to their owners | — | No 501 in `/v1/openapi.json` |

#### Wave 6: Hardening

| ID | Package | Builds |
| --- | --- | --- |
| **W6-LOAD** | Load | Campaign-scale load; runner at 1,000 calls per copy |
| **W6-FAIL** | Failure drills | Every row of 13.1, timed, with runbooks checked |
| **W6-SEC** | Security review | An independent review of the whole repository against section 12; SOC 2 readiness notes |


### 20.6 Dependency graph (code dependencies beyond contracts)

Almost every package depends only on Wave 0. The few real code dependencies are:

| Package | Needs merged first | Why |
| --- | --- | --- |
| W1-SETUP, W1-RUN | W1-EVT (`emit`), W1-CRED (`credentialFor`) | They call the real implementations in the Wave 1 integration test. Until then they use the fakes |
| W1-TOOLS | None to build; W1-APPT, W1-KNOW, W2-CONS and W2-TASK's held callbacks to integrate | Service interfaces are in contracts |
| W1-KNOW | None to build; W1-PARSE, W1-UPL and W1-SUPB to integrate | It reaches the parser through `DocumentExtractor` and storage through `BlobStore`, using their fakes until then |
| W1-UI | W1-KIT for the staging end-to-end test | It builds against the generated client and a mocked token |
| W2-DIAL | W2-RULES, W2-TASK, W1-LIM (reservations) | Integration only |
| W4-RATE | W1-LIM | It extends the managed-plan counters |
| W3-DRILL | W3-UV, W3-TX, W3-TPUF, W1-FAIL | Drills use them |


### 20.7 Integration checks (one per wave)

The integrator runs these on `main` after a wave's packages merge. The next wave starts only when its check passes.

| Check | What must work, on fakes in CI and then on staging with real vendors |
| --- | --- |
| **Check 0** | Both roles start on Bun and Node; `/v1/openapi.json` complete; the generated client builds in the UI repository |
| **Check 1 (inbound)** | A full inbound call: webhook → accept → sideband → a tool call that books an appointment → transcript turns → `call.turn` on the events stream → the call shows live in the Voice UI. Also: a document with a scanned page is uploaded, processed and found by a call's search, then deleted with every store verified; an organization out of minutes goes to the safety net; a runner killed mid-call is taken over; a drained deploy keeps the call; an organization's bad key falls back to the default; a callback a caller asks for is held for the staff, and "stop calling me" puts the number on the do-not-call list; a restore drill that replays deletions; a load test and 24-hour soak. **Then the pilot** |
| **Check 2 (outbound)** | A callback task dials on Out-A; an injected pre-ring failure moves to Out-B; voicemail is detected; opt-out writes do-not-call; 100 team calls |
| **Check 3 (fallbacks)** | An OpenAI outage drill moves inbound to Ultravox within capacity and the rest to the safety net; carrier drill to Telnyx; a search index switch to turbopuffer and back; switch-back by command; restore into AWS |
| **Check 4 (billing)** | Checkout in Stripe's test mode; usage → credits; a payment matches its order; past-due grace; Stripe and Authorize.net pass the contract suite |
| **Check 5** | Campaign on staging with pacing; CLI against staging; every endpoint implemented |


### 20.8 Running it

**The status board.** `STATUS.md` in the repository root, owned by the integrator. It has one row per package: owner agent, branch, state (not started, building, in review, merged, blocked), blockers and change requests.

**The brief each agent gets.** Copy this template, fill in from the package card, and give it to the agent with read access to the repository and the design document:

```text
You are building work package <ID> "<title>" for DevResponse Voice.
Repository: devresponse/devresponsevoice (or <other repo>). Branch: wp/<id>-<slug>, from main.
Read first: AGENTS.md, packages/contracts (all), and design sections <list> in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: <folders>. Write nowhere else. Need a contract change? Open a contract change request.
Build: <builds column>.
Done when: <done column>, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in <your package>/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

The briefs for Wave 0 (F1 to F5) and for the phase 0 scripts (P0-1) are already filled in, in `docs/briefs/`.

**Order of work for one person supervising.**

1. Run Wave 0 with one agent (F1), then three (F2 to F4), then F5. In parallel, start P0-1 and the account setup (H1).
2. Launch Wave 1. That's up to 21 agents. If that's too many to review, start with the call path:
   - W1-OA, W1-TW, W1-SETUP, W1-RUN, W1-TOOLS, W1-EVT, W1-CRED, W1-FAIL, W1-KIT and W1-UI
   - then the rest.
3. Fold the phase 0 recordings into the fakes as soon as they exist. Rerun every adapter's contract suite.
4. Run Check 1, the pilot, and then release 1. Start Waves 2 and 3 together.
5. Waves 4, 5 and 6 in order, each behind its check.

**Pace.** The agents' build time is not the limit. The limits are:

- human review of pull requests
- phase 0 calls and vendor approvals (Polar's review can take up to 2 weeks)
- staging drills with real phones
- the pilot

Plan each wave around those.

---

## 21. Text chat

Approved by Yuri on 25 December 2026. A chat an organization puts on its website, and later in messaging apps, that answers visitors from the same facts and knowledge base as its phone agent. It places no call and costs no per-minute charge.

DevResponse Voice and DevResponse Kit are parts of one product offering, allopages.com, while they stay in separate repositories. Voice's APIs become front-facing for it: the public chat API below serves visitors with no kit account, and `/v1`, with the kit's tokens, serves the organizations.

### 21.1 Answer levels

| Level | What answers | Cost per answer |
| --- | --- | --- |
| 1. Instant | Hours, services and passages found by keyword, written from Postgres with no model and no embedding call | None beyond our own servers |
| 2. AI | Search first, then one streamed model call given the passages, the core facts and the last few messages | OpenAI Sol at first: about US$0.008 for 2,500 tokens in and 300 out |
| 3. Actions | Taking a message, asking for an appointment, handing over to the team; at most 3 model steps | As level 2, per step |

- An organization chooses `instant` or `ai` for each widget. A widget on `ai` answers at level 1 whenever AI can't be used: the month's allowance is spent, the platform's daily limit is reached, or the model fails before its first word. The chat never switches off for cost.
- **Allowance.** 300 free AI replies for each organization in a calendar month (its own time zone). The number is a stored setting, not code: operators change the default for everybody, or set one organization's own number, through `/v1/ops/chat`, and it applies from the next reply. A reply is counted before the model is called and given back when the model fails before its first word.
- **Daily limit.** A platform-wide number of AI replies a day bounds the bill if the chat is abused. It is a setting of the same kind.
- **Model.** A dependency of its own, `llm.chat`, so chat and LLM jobs move separately. OpenAI live, with `gpt-6.2-sol` as the starting model (a setting, `OPENAI_CHAT_MODEL`); Anthropic the coded fallback. An organization with its own OpenAI key runs on that key (7.5).

### 21.2 Where it runs

- **A role of its own.** The one image gets a fourth role, `chat`, which serves only the public chat routes and `/healthz`, with its own small database pool, so a busy chat can't take connections from call webhooks. The edge serves the same routes while `CHAT_ON_EDGE` is `true` (the default), for a computer, the prototype and the pilot; staging and production set it to `false` once their `chat` service runs.
- **The widget.** A loader of at most 4 KB (compressed) adds a button to the site; the panel, at most 40 KB, opens in an iframe on our own origin, so the site's code can't read the chat and the chat's styles can't break the site. It is written with Preact and bundled when the image is built.

### 21.3 Public chat API

Public: no kit token. A visitor's session token is the bearer; it is random, stored only as a hash, and names one conversation. CORS allows every origin, with no cookies, because the allowed websites are enforced where a browser can't lie about them: the iframe's page sends `frame-ancestors` with exactly the widget's websites. Every route is in the OpenAPI document (10.8).

| Endpoint | What it does |
| --- | --- |
| `GET /chat/v1/loader.js` | The script a website adds: `<script async src="…/chat/v1/loader.js" data-widget="…">` |
| `GET /chat/v1/frame/{key}` | The panel's page, framed only by the widget's own websites |
| `GET /chat/v1/assets/{file}` | The panel's script and style |
| `GET /chat/v1/widgets/{key}` | What the panel shows before a chat starts: title, greeting, colour, languages, suggested questions |
| `POST /chat/v1/sessions` | Starts a conversation and returns its session token |
| `POST /chat/v1/messages` | Sends a message; the answer is a stream of server-sent events |
| `GET /chat/v1/messages` | The conversation so far, or what came after a message |

**Protocol.** The message request is AG-UI's `RunAgentInput` and the stream is AG-UI events (run started, finished and failed, and text start, content and end), so any AG-UI client can use it. Sources are a custom event. The server keeps the history: it reads only the last user message of the request. MCP and NLWeb come later.

### 21.4 Admin API

In `/v1`, with kit tokens, as in 10.4.

| Resource | Endpoints |
| --- | --- |
| Chat widgets | `GET/POST /v1/chat/widgets`; `GET/PATCH/DELETE /v1/chat/widgets/{id}`: agent, websites, look, greeting, suggested questions, answer level. Needs `voice.agents.manage` |
| Chat conversations | `GET /v1/chat/conversations`; `GET /v1/chat/conversations/{id}` (with its messages); `DELETE` erases one. Same permissions as calls |
| Chat allowance | `GET /v1/chat/usage`: this month's AI replies and the limit |
| Operators | `GET/PATCH /v1/ops/chat/settings` (the default monthly allowance and the daily limit); `GET/PUT /v1/ops/chat/orgs/{id}` (one organization's own allowance) |

### 21.5 Data

| Table | Key columns |
| --- | --- |
| `chat_widgets` | public key, agent_id, name, websites, look, greeting, suggested questions, languages, answer level, enabled |
| `chat_conversations` | widget_id, channel, session token hash and expiry, language, page, who answers, last activity |
| `chat_messages` | conversation_id, order, sender (visitor, agent, staff), text, sources, how it was answered (instant or AI), model, tokens |
| `chat_usage` | org_id, month, AI replies |
| `chat_org_settings` | org_id, monthly AI replies (null: the default) |
| `chat_platform_settings`, `chat_platform_usage` | The operators' defaults, and AI replies per day |
| `chat_channels` | Step 4: kind, encrypted key, route token, status |

Every organization table has forced row-level security. A public key and a session token are looked up as the platform, to find the organization; everything else runs as the organization.

### 21.6 Safety and privacy

- **Abuse.** Limits per visitor, per address and per conversation; an optional human check before a session starts (Cloudflare Turnstile, or any service with the same `siteverify` request); the monthly allowance and the daily limit above.
- **Untrusted words.** A visitor's message and the organization's passages reach the model as data, and the model has no tool at level 2. Answers are shown as text with safe links, never as HTML.
- **AI notice.** The panel says that the assistant is automated before the first message.
- **Retention.** Conversations are deleted 90 days after their last message. No network address is stored. An organization can erase one conversation at once.

### 21.7 Steps

| Step | What |
| --- | --- |
| 1 | Instant answers: tables, the public API, the widget, the admin and operator endpoints, limits |
| 2 | AI answers over `llm.chat`, streamed, with the allowance and the daily limit |
| 3 | Messages, appointment requests, team replies and handover; the chat screens in the Voice UI |
| 4 | Messaging apps behind one channel adapter: Telegram first, then Messenger and Instagram, WhatsApp, SMS |

---

## 22. QR codes

Asked for by Yuri on 30 December 2026. A QR code an organization prints and puts on its door, counter or tables. Whoever scans it lands on any website the organization chose, or on its public business page, such as its page on AlloPages. The printed page follows the current product's.

### 22.1 A code and where it leads

- **The printed code holds a short address of Voice's own**, `https://<origin>/q/<slug>`, and never the website itself. So where it leads can change after it is printed, and scans can be counted. The slug is 10 random letters and digits that can't be mistaken for each other. It is never given again, not even after the code is deleted.
- **Two kinds of target.** `url`: any `http` or `https` address of its own. `profile`: the organization's public business page, one address kept once for all its codes. Changing that address moves every such code.
- **Refused addresses.** Anything but a web page, an address with a name and password in it, and the address of another code, because two codes could then send a phone round in circles. That goes for every host that serves `/q`, however the address is written. An address has at most 2,000 characters, counted as a browser writes it.
- **The origin** is `QR_PUBLIC_ORIGIN`, or `VOICE_PUBLIC_ORIGIN` without it. A code keeps the origin it was made with, so an origin once used has to keep answering. Production should set a short domain of its own before the first code is made: a browser that blocks a domain because one code led to a harmful page would otherwise block the API's.
- An organization has at most 500 codes. Codes are part of every tier and use no credits.

### 22.2 What a scan does

`GET /q/{slug}` is public and served by the edge, not by the `chat` role. It answers a `302` to where the code leads now, never cached and never listed by a search engine, and adds one to the code's count for the day. `HEAD`, which apps send to preview a link, isn't counted.

A code that is off, blocked by an operator, deleted or unknown, whose organization is suspended, or that has no public business page to open, answers `404` with one short page in the visitor's language. Whoever scans isn't told which it was. One address may scan 600 times in 10 minutes, since a whole shop can share one; an IPv6 address counts as its /64.

Anybody can scan, so scans may take only a little of the edge, whose database connections also serve calls. At most three codes are looked up at a time, and scans of one code that come together share a lookup. The visitor never waits for the count: scans are added up in memory and written a second later, so a crash loses at most that second's. When the database fails or takes more than 3 seconds, the visitor gets a `503` with a page that says to try again.

### 22.3 Admin API

In `/v1`, with kit tokens, as in 10.4. All need `voice.agents.manage`.

| Resource | Endpoints |
| --- | --- |
| Codes | `GET/POST /v1/qr/codes`; `GET/PATCH/DELETE /v1/qr/codes/{id}`: name, target, on or off, how the sign is printed, the address the code holds, where it leads now, and its scans (in all, in the last 30 days, and the last one) |
| Settings | `GET/PATCH /v1/qr/settings`: the public business page |
| Operators | `GET/PATCH /v1/ops/qr/codes/{slug}`: whose a printed code is and where it leads, and blocking it, which its organization sees and can't lift. With `voice.ops.*`, as in 10.4 |

A scan between a read and a change doesn't refuse the change: `If-Match` looks only at what a change replaces.

### 22.4 Data

The schema `qr`, a module like the others (`db/README.md`), with nothing that points into it from another module.

| Table | Key columns |
| --- | --- |
| `qr.codes` | slug (unique), name, target, target_url, enabled, the sign (template, size, mark, message, language), origin, blocked_at, deleted_at |
| `qr.scan_days` | code_id, day in the organization's time zone, scans, last_at |
| `qr.org_settings` | org_id, profile_url |
| `qr.target_changes` | code_id (null for the public business page), who, when, the old and new target and address. Only ever added to |

Every table has forced row-level security. A slug is looked up as the platform, to find the organization; everything else runs as the organization. **Privacy:** a scan adds to a count and nothing else is kept: no address, no device, no cookie.

### 22.5 The screens and the printed page

`/app/voice/qr-codes` lists the codes with where they lead and their scans, and holds the public business page's address. Each code's own page changes it, shows the sign as it will print, prints it, and saves the code alone as PNG or SVG. The browser draws all of it from what the API returns (NF-21). The flag `qr-codes` hides the screens and is on by default; it doesn't stop codes that are printed.

| Choice | Options |
| --- | --- |
| Template | Signal (a yellow card), Front desk (white, less toner), Night (black) |
| Size | A4, A5, A6 or A7: 1, 2, 4 or 8 signs to a sheet of A4, with cut lines and at least 5 mm of white at the edge |
| In the code | The product's name on a plate, or nothing. A name needs error correction H and an address of at most 58 bytes; a longer one gets a plain code |
| Words | The organization's name, a message of up to 80 characters or the sign's own words, in any of the UI's 8 languages |

### 22.6 Later

AlloPages could send a claimed business's page address by itself, with its enrolment, so nobody types it. Until then a person enters it once.

---

## Appendix A. Bun check

Tested Dec 2, 2026 in a cloud container, Bun 1.4.4 against Node 22. The scripts are in `bun-check/`: `test.ts` for compatibility, and `srv.ts` and `cli.mjs` for the load test. Run `bun run test.ts` against a local Postgres on port 5433.

**Compatibility.** Every library in this design runs on Bun unchanged:

| Check | Result |
| --- | --- |
| AES-256-GCM envelope encryption (`node:crypto`) for organization keys | Pass |
| Kysely + `pg` on Postgres 16: job claim with `SKIP LOCKED` | Pass: two workers got different jobs |
| `pg` `LISTEN/NOTIFY` (`credentials_changed`) | Pass |
| Hono webhook + Twilio signature check (`twilio` SDK) | Pass |
| OpenAI webhook signature (`openai` SDK `webhooks.unwrap`, event `live.transport.incoming`) | Pass |
| MCP tool server over streamable HTTP, plus an MCP client calling a tool | Pass, with a new server and transport per request |
| OpenAI SDK sideband client opening with its auth header, against a fake server | Pass |
| Native WebSocket client with an auth header | Pass |
| Anthropic, ElevenLabs and Postmark SDKs load; S3 presigned URL; Zod 4 JSON Schema | Pass |
| Hono `streamSSE` fed by `NOTIFY`: organization isolation and `Last-Event-ID` replay | Pass |
| Document libraries on synthetic files (Dec 3, during the upload research; scripts not kept): unpdf, pdf-inspector, mammoth, tesseract.js | Pass on Bun 1.4.4: a 200-page, 24 MB PDF in 0.2–0.5 s with 90–230 MB of memory; one clean page through OCR in 0.35–0.4 s. The PDF libraries and OCR also passed on Node 22 |

**Load.** Sideband-like WebSockets in one process, 20 JSON events a second each, for 20 s:

| Runtime | Sockets | Events/s | Memory (RSS) | CPU |
| --- | --- | --- | --- | --- |
| Node 22 | 200 | 3,980 | 59 MB | 3% |
| Bun 1.4.4 | 200 | 3,966 | 33 MB | 3% |
| Node 22 | 1,000 | 19,850 | 134 MB | 16% |
| Bun 1.4.4 | 1,000 | 19,905 | 41 MB | 10% |

Bun used about a third of the memory and about a third less CPU per open call connection. Real runners also save transcripts and run tools, so section 13.2 plans 500 calls per copy. Not tested here, and covered in phase 0: real vendor calls, a live GPT-Live sideband, and a 24-hour soak.

## Appendix B. Facts carried over from the current product

These were read from the current product's repository and shape choices in this design.

| Fact | Where it matters |
| --- | --- |
| GPT-Live followed the greeting command on only 8 of 15 phone calls, and spoke 1.9–4.2 s after attach (`docs/voice/runtime.md`) | The greeting nudge and the recorded opening (9.1, 9.2) |
| The existing `outbound_call_attempts` billing meter means **call transfers**, not outbound AI calls | Voice counts outbound seconds as their own usage kind (8, 14.4) |
| The silence timeout is 75 s (`SILENCE_TIMEOUT_MS`) | IN-6 |
| A keypad PIN and texted-code flow for appointment changes already exists (`contact_passcodes`, `requestKeypadPasscode`, `sendAppointmentChangeOtp`) | IN-5 and `verifyCaller` (10.3) |
| Contacts carry time zone, preferred locale, SMS consent and a block flag, unique per organization and phone | `contacts` (8) |
| Branded plans are already priced in CAD (a voice rate of 18 cents CAD on Pro) | The CAD catalog (14.3) |
| Allowances reset on the 1st (UTC), edited plans stopped matching invoices, and usage was counted in Redis | The three billing problems section 14 fixes |
| Out-A cost per connected minute: GPT-Live US$0.050, Twilio termination US$0.0095 (CA) to 0.0100 (US), tool model and hosting under US$0.001: about US$0.061 | 13.3 |

## Appendix C. Architecture review record

A senior-architect review of this design on Dec 2, 2026 raised the findings below. Yuri approved every recommendation, and all of them are already in this document.

| Finding | Decision | Where |
| --- | --- | --- |
| When our edge, database or every engine is down, callers simply fail, and an organization out of minutes gave callers a busy signal | A safety net at the carrier: forward to the backup number, else voicemail; also used when out of minutes or suspended | IN-10, 6.2, 9.1 |
| Railway volume snapshots until phase 3, for consents, do-not-call and the ledger | WAL-G continuous backups with point-in-time restore from phase 1 | NF-17, 4.4 |
| A `bigserial` cursor skips events that commit out of order | Read below the safe transaction horizon, in order of transaction and then `id`; clients drop repeated IDs; `NOTIFY` only as a wake-up | 10.9 |
| Breakers counted failures per vendor, so one organization's account could switch everyone, and the chain could overload ElevenLabs | Breakers per account, rate-based with a minimum volume, synthetic probes, capacity check before switching | 7.3 |
| No SLOs, paging or on-call | Operations section with SLOs, probes, paging, runbooks | 13.4 |
| Deploys depended on an unverified sideband re-attach | Drain as plan B; Responses delegation preferred unless client is 300 ms faster | 4.3, 9.3 |
| Outbound caller ID reputation not designed | Numbers at the dialing carrier, Trust Hub, answer-rate tracking | 11.3 |
| `store: true` and no default retention | `store: false`; default retention per data type | 10.2, 12 |
| `vector(1536)` can't hold every fallback's vectors | 1024 dimensions on every provider | 4.4, 8 |
| Behaviour when the kit is down undefined | Last-known JWKS, fail-safe org sync, Neon kept awake in the same region | 6.4 |
| One developer, a long phase 1, load tests last | Pilot inside phase 1; load test and soak at its exit; accepted risk stated | 17 |
| Home-grown job queue | pg-boss | 5 |
| ElevenLabs Ready by phase 3 for 4–40 calls | Coded; Ready when an Enterprise plan or a customer needs it | 4.1, 7.4 |
| Stripe tax registrations prepared for a fallback that may never run | Started only when a switch to Stripe becomes likely | 14.2 |
| Master key in Railway's environment | Organization keys wrapped by AWS KMS | 7.5, 12 |
| Inconsistencies: keypad wording, `orgs.plan`, plain phone-number hashes, ID formats, webhook retries, code-size total | Fixed | 4.1, 8, 10.4, 10.5, 15 |
