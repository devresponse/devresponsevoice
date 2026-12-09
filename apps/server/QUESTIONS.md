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

