# W1-INFRA: Infrastructure

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-INFRA "Infrastructure" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-infra-railway, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-INFRA reads" in docs/briefs/W1-INFRA.md;
and design sections 4.4, 5, 7.1, 7.7, 9.3 and NF-17 (in 2) in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: infra/, except infra/aws/ and infra/dns-2/, which are W3-AWS's. Write nowhere else. Need a
contract change? Open a contract change request.
Build: the Railway configuration for the edge, the runner and the parser (no secrets, private
network only), in two environments: every merge to main deploys to staging, and production takes
only a build a person promotes from staging, in one step (9.3); the Postgres 18 image with pgvector
and WAL-G to R2, kept 30 days; the deletion-log bucket; an R2 lifecycle rule on the staging prefix;
the point-in-time restore script and its runbook, with the deletion replay; the octoDNS zone.
Done when: a restore drill on staging recovers to a chosen minute and replays the deletions logged
after it, and a merge deploys to staging and never to production, plus the definition of done in
AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in infra/QUESTIONS.md, choose the most conservative
reading, and flag it in the pull request.
```

## The contracts W1-INFRA reads

Paths are in `packages/contracts/`. W1-INFRA implements no interface, so it reads very little of the package.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out |
| `src/vendors/blob-store.ts`, the key layout in its comments | Which prefixes the buckets hold (`staging/`, `orgs/{org}/files/…`), for the lifecycle rule and the backups' bucket policy |
| `RETENTION_DEFAULTS` and `PLAN_CALL_LIMIT_SECONDS` in `src/constants.ts` | How long backups and objects are kept, and the longest call a runner's drain must wait for |
| `QUESTIONS.md` entries Q38 and Q196 | What a deletion record holds (what the replay reads), and the deploy drain against a 30-minute call (open item: yours, back to Yuri if Railway can't allow it) |

## Notes for this repository as it is today

- **The folder.** The integrator created `infra/` with a `package.json` (`@devresponse/voice-infra`), a `tsconfig.json`, a `README.md` and a `runbook.md`, and listed it in the root `workspaces`, so you never edit a root file. Scripts you write in TypeScript go in `infra/src/` and `infra/test/`, and the root typecheck already covers `infra/**/*.ts`. Follow AGENTS.md's conventions: web-standard and `node:` APIs only, tests that run on Bun and Node 24.
- **No real key goes into GitHub, in any form** (AGENTS.md, "Where keys live"; Yuri, 8 December 2026). Production keys live only in Railway's secret store. Staging deploys on its own through Railway's own GitHub connection watching `main`, not through a workflow holding a Railway token. Production is promoted by a person in Railway, in one step. `.github/workflows/` is not yours (F1 and the integrator): if you find you need a workflow, say why in your pull request and the integrator decides.
- **Nothing here is live yet.** Yuri hasn't opened the Railway projects, R2 or the other accounts (STATUS.md, "Human track", H1). Build and test everything that runs without them: the Postgres image's settings, WAL-G backup and point-in-time restore against an S3-compatible store started in your test (such as MinIO in a container), and the deletion replay, on both runtimes. Write in `infra/runbook.md`, step by step, what Yuri does in Railway, Cloudflare and DNS, and what the staging drill runs once those exist. The card's done check (the drill on staging) then waits only for H1, which the pull request says.
- **The image.** The `Dockerfile` at the root is F1's, and its one image runs every role (`ROLE=edge|runner|parser`, `PORT` 8080; AGENTS.md, "Toolchain"). Point each Railway service at it; don't copy it. The Postgres image is a separate one of yours (design 4.4: Postgres stays in our own Docker image). Cloud sessions can't reach `deb.debian.org`, so an image may not build locally there; CI builds and scans images.
- **Migrations before the roles start.** Each deploy applies the migrations (`packages/db`: `node packages/db/src/cli.ts migrate`) before the new edge, runner and parser start, for example as Railway's pre-deploy command. The jobs runner and the adapter lookup need them (STATUS.md, F5's row), and `bun run smoke` in CI still starts the roles against a database without them.
- **Drain.** 9.3: a deploying runner stops taking leases and stays up until its last call ends, at most the plan's call limit (30 minutes, `PLAN_CALL_LIMIT_SECONDS`). Check what Railway's overlap and draining settings allow. If they can't keep an old copy for 30 minutes, record it in `infra/QUESTIONS.md` and flag it: Yuri decides (contracts Q196).
- **The deletion log.** 7.7: every verified deletion is also written to a bucket outside the database, so a restore can replay deletions logged after its restore point. W1-KNOW and W1-API write the records (packages/db `SCHEMA.md`, "deletions"); you provide the bucket, its retention and the replay step of the restore.
- **The parser.** Its service has no database URL, no storage or model keys, and is reachable only over the private network (7.7).
