# DevResponse Voice

AI phone agents that answer and place calls for organizations, by DevResponse.

Copyright (c) 2026 devresponse. All rights reserved: the code is public to read, and no licence is granted ([LICENSE](LICENSE)). Third-party material keeps its own licence ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

Contributions from outside are not accepted for now: pull requests and issues from outside the team are not merged or acted on. To report a vulnerability, follow [SECURITY.md](SECURITY.md).

**Status (Dec 8, 2026):** the design is approved (Version 1) and Wave 0 of the build plan is under way. F1 (the repository and toolchain) and F3 (the contracts) are merged, and the first phase 0 scripts (P0-1) are in. No product feature is built yet. [STATUS.md](STATUS.md) has the state of every work package.

## Start here

| You are | Read |
| --- | --- |
| New to the project | This file, then section 1 (Summary) of the [design](docs/design/devresponse-voice-design.md) |
| An agent building a work package | [AGENTS.md](AGENTS.md), your brief in [docs/briefs](docs/briefs/), and only the design sections it lists |
| The integrator | [AGENTS.md](AGENTS.md), design section 20 and [STATUS.md](STATUS.md) |

## What's here

| Path | What |
| --- | --- |
| [docs/design/devresponse-voice-design.md](docs/design/devresponse-voice-design.md) | The approved design and the only design document. Sections 1 to 19 design the product; section 20 is the build plan for parallel agents |
| [docs/design/research/](docs/design/research/) | Research behind design choices: today, the document upload pipeline (design 7.7) |
| [docs/design/bun-check/](docs/design/bun-check/) | The Bun compatibility and load-test scripts behind the design's Appendix A. Evidence only, not part of the build |
| [docs/briefs/](docs/briefs/) | Filled-in briefs for the first work packages, ready to give to an agent |
| [STATUS.md](STATUS.md) | The status board: every work package with its owner, branch and state, plus the accounts to create |
| [AGENTS.md](AGENTS.md) | The rules every agent and person follows in this repository |
| [SECURITY.md](SECURITY.md) | How to report a vulnerability, and the checks that guard the repository |

## The product in brief

- A caller reaches an organization's AI agent through a Twilio SIP trunk connected straight to OpenAI GPT-Live. No call audio passes through our servers.
- One TypeScript service on Bun + Hono, with the roles `edge`, `runner` and `parser`, runs in Docker containers on Railway with Postgres 18 (with pgvector) and pg-boss jobs. Node 24 runs the same code as the fallback.
- Every vendor has a second implementation in code, switched on by a failover mechanism. When Voice can't answer, a safety net at the carrier forwards the call to the organization's backup number or takes a voicemail.
- Everything people do goes through one API: `/v1`, and `/v1/ops` for the operator. The Voice UI is a DevResponse Kit satellite that uses only that API.
- People, sign-in, organizations and roles live in DevResponse Kit, and Voice accepts its tokens.

## Plan

| Release | Content | Weeks, one developer |
| --- | --- | --- |
| 0. Prove | Test calls and vendor checks (design section 19) | 1–2 |
| 1. Inbound core | Inbound calls, tools, knowledge, safety net, organization credentials, backups, consent and opt-outs, callback requests held for staff, the Voice UI | 13–17 |
| 2. Outbound | Automatic callbacks, reminders, the rules engine, both outbound routes | 5–6 |
| 3. Fallback vendors | Ultravox, Telnyx and turbopuffer Ready; every fallback Coded | 6–9 |
| 4. Billing | Tiers, AI credits, our own ledger, Stripe live and Authorize.net second | 5–7 |
| 5. API, screens and campaigns | The full API, the remaining screens, campaigns | 3–4 |
| 6. Hardening | Load and failure drills | 1 |

The build plan (design section 20) runs each release as waves of work packages. Separate agents build them in parallel, each on its own branch, against contracts frozen in Wave 0.

## Related repositories

| Repository | Role for Voice |
| --- | --- |
| `devresponse/devresponsekit` | DevResponse Kit: identity, organizations, roles and API keys. Voice's kit changes (W1-KIT) are made there |
| `devresponse/devresponseapps` | The Voice UI, `app-voice`, built from `app-shared` (W1-UI and the other UI packages) |

## Decisions

Yuri approves design changes, and the accounts and credentials. Pull requests merge without his approval once the checks pass (his instruction of 4 December 2026), and the integrator merges them in dependency order (AGENTS.md rule 8). Whether he is told or asked anything between waves is an open question to him; until he answers, the integrator starts each wave when the previous wave's integration check passes. Section 18 of the design lists every decision made so far.
