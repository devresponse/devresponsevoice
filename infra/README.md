# infra

`@devresponse/voice-infra`, owned by W1-INFRA (design 20.2, 20.5): what Voice runs on, as code. `infra/aws/` and `infra/dns-2/` are W3-AWS's.

| Path | What | Design |
| --- | --- | --- |
| `railway/project.ts` | Railway's project definition (Infrastructure as Code, applied with the Railway CLI): `postgres`, `edge`, `runner` and `parser` in `staging` and `production`. Staging's app services follow CI's checked `main` image (`ghcr.io/devresponse/devresponsevoice:main-bun`); production runs only the image digest a person promotes (`PROMOTE_IMAGE`), and its database stays on its own commit (`POSTGRES_COMMIT`). No secret: each is `preserve()`d in Railway | 4.4, 9.3 |
| `src/load/` | `bun run load`: fills a database of its own with up to millions of organizations and text conversations, any number of times, and times the inbox on them ([docs/load-data.md](../docs/load-data.md)). For a local server | 6.4 |
| `railway/prototype.ts`, `src/prototype.ts`, `src/prototype-deploy.ts`, `src/prototype-compose.ts`, `src/prototype-check.ts`, `src/run-program.ts`, `railway/prototype-kit.json`, `postgres/initdb/20-kit.sh` | The prototype: DevResponse Kit and Voice in one Railway project on one Postgres container with two databases, deployed by `bun infra/src/cli.ts prototype up <name>` or a Railway template, and booted by CI on every pull request ([docs/deployment/railway-prototype.md](../docs/deployment/railway-prototype.md)). Not staging or production | 6.4, 9.3 |
| `railway/migrate.sh` | The edge's and the runner's pre-deploy command: the migrations, before the new copies start | 9.3 |
| `src/topology.ts` | The services as data: copies, overlap and draining, the only public service, each one's variables | 4.4, 7.7, 9.3 |
| `postgres/` | Voice's Postgres image: Postgres 18 with pgvector, WAL-G built from a pinned commit, archiving at least once a minute, a daily base backup, 30 days kept, the daily report of the `backups` dead man's switch, and the restore to a chosen minute | 4.4, 7.7, 13.4, NF-17 |
| `r2/` | The R2 buckets' rules: the staging prefix's backstop, the backups' 30-day lock, and the deletion log's lock and expiry. Written by `bun run r2` from `src/r2.ts` | 7.7 |
| `src/deletion-log.ts` | Reading the deletion log from 10 minutes before a restore point (its key layout and entry are contracts, `documents.ts`) | 7.7 "Restores" |
| `src/replay.ts`, `src/cli.ts` | The deletion replay: `bun infra/src/cli.ts replay --log <folder> --after <minute> [--apply]` | 7.7 "Restores" |
| `src/drill.ts` | The restore drill, run locally in containers: restore to a minute, then the replay | NF-17 |
| `dns/` | octoDNS: the `voice.devresponse.com` zone | 7.1 |

Everything runs on Bun and Node 24. How to set it up, deploy, promote, restore and drill: [runbook.md](runbook.md). Open questions: [QUESTIONS.md](QUESTIONS.md).

## Tests

`bun test infra` and `node toolchain/testing/src/run-node.ts infra`, with `DATABASE_URL` as for packages/db (the replay's tests make a database of their own). They hold the Railway definition to the design (a merge reaches staging and never production; every variable the packages declare is named, so an apply deletes none; only the edge is public; the parser has no database URL or keys; the runner drains for the longest call; no secret in the file), the R2 rules and the image's settings to the contracts' numbers, and the replay to a real Postgres.

The drill needs Docker and gpg, so CI doesn't run it; run it after changing `postgres/`, the replay or the deletion log:

```sh
docker build -f infra/postgres/Dockerfile -t voice-postgres:local .
bun infra/src/drill.ts && node infra/src/drill.ts
```
