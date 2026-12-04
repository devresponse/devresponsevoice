# Rules for agents

Read this before doing anything in this repository. It applies to every agent and every person working here.

## The design is the source of truth

[docs/design/devresponse-voice-design.md](docs/design/devresponse-voice-design.md) is the approved design (Version 1). When code and design disagree, the design wins until Yuri approves a change to it. Don't edit the design inside a work package; raise the question instead (rule 9).

Read only what your task needs:

1. This file.
2. `packages/contracts`, once it exists (Wave 0, F3).
3. Your brief in `docs/briefs/`, or your package card in design section 20.5, and only the design sections it lists. Read nothing else of the design unless a question forces you to.

## Working rules (design 20.3.1)

1. **Write only in your folders.** Every folder has one owning work package (design 20.2). Need a change elsewhere? Open a contract change request (design 20.3.3) instead of editing it.
2. **Contracts are read-only.** Import from `@devresponse/voice-contracts`. Never copy or redefine a type.
3. **Build against fakes.** Every vendor and every other domain is reached through its interface. The fakes and contract suites in `packages/contracts` are the test doubles.
4. **Self-register; never edit a central list.** Routes, jobs, migrations, environment variables, permissions in use and runbooks are discovered from conventional files in each package:
   - `routes.ts` exports an `OpenAPIHono`
   - `jobs.ts` exports job definitions
   - `migrations/*.sql`
   - `env.ts` exports a Zod schema
   - `runbook.md`
5. **Migrations** are named `<UTC timestamp>_<package>_<what>.sql`, in the package's own `migrations/` folder. A package may add tables and columns. Changing a table another package owns needs a change request.
6. **Never commit generated files:** `openapi.json`, `api-client/`, or `bun.lock` changes made only by regeneration. CI regenerates them on `main` after each merge.
7. **Definition of done** (all required):
   - unit tests and the contract suites pass on Bun **and** Node 24
   - lint passes: no `Bun.*`, import boundaries, no Voice database code in UI or CLI
   - every route you own is implemented (no 501 left)
   - the OpenAPI diff shows no breaking change
   - a `README.md` and a `runbook.md` exist in your package
   - no TODOs without an issue link
8. **Small pull requests.** Work on a branch named `wp/<id>-<slug>`, made from `main`, and rebase on `main` at least daily. One work package can merge in several pull requests. Nobody pushes to `main` directly: the integrator merges in dependency order.
9. **Ask, don't guess.** When the design doesn't answer something, add an entry to `QUESTIONS.md` in your package, take the most conservative reading, and flag it in the pull request.

## Rules that apply everywhere

- **Names.** The product is DevResponse Voice and the brand is DevResponse. CLI `drv`, packages `@devresponse/voice-*`, headers `DR-Act-As` and `X-DR-Task`. The older product is called "the current product" in code and docs.
- **Terms.** Organization (`org`, `org_id`), never business. Agent, never receptionist. Knowledge tables use the `kb_` prefix (`kb_docs`, `kb_chunks` and so on); API paths, permissions and tools keep the full word "knowledge".
- **Runtime.** TypeScript on Bun 1.4 with Hono. Node 24 runs the same code as the fallback, so use only web-standard and `node:` APIs, never `Bun.*`.
- **API only.** The Voice UI, the CLI and every integration use `/v1` and `/v1/ops` through the generated client, `@devresponse/voice-api-client`. No UI reads the database, calls internal functions or gets a private endpoint. Every route is declared through `@hono/zod-openapi`, with a scope.
- **No vendor lock-in.** Code never names a vendor. It asks for the active adapter with `adapterFor(dependency)`. Every vendor has a second adapter, and only one runs live.
- **Two databases.** Voice never connects to DevResponse Kit's database. People, organizations, roles and API keys come from the kit's tokens and its `/api/v1`.
- **Tenant isolation.** Every organization table has `org_id` and forced row-level security, and work runs as the organization. A test must prove that one organization can't read another's rows.
- **Untrusted files.** Only the `parser` role opens uploaded files, each in a child process with time and memory limits (design 7.7).
- **Secrets and data.** Never commit secrets, `.env` files, real phone numbers or customer data. Use fakes and recorded fixtures.

## Where things go

| Path | Owner | What |
| --- | --- | --- |
| `STATUS.md` | Integrator | One row per work package: owner, branch, state, blockers and change requests |
| `docs/design/` | Integrator, with Yuri's approval | The design, its research and its test evidence |
| `docs/briefs/` | Integrator | Filled-in briefs for work packages |
| `docs/runbooks/` | W1-OPS (the index) | Each package adds its own `runbook.md` |
| `<package>/QUESTIONS.md` | The package | Questions the design didn't answer, with the reading you chose |

## Other repositories

- `devresponse/devresponsekit`: DevResponse Kit. Voice's kit changes (W1-KIT) are made there, under that repository's own rules.
- `devresponse/devresponseapps`: the Voice UI (`app-voice`, built from `app-shared`). The UI packages are built there, under that repository's own rules.
