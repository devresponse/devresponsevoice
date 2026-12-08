# Questions: F2, packages/core

Questions the design didn't answer while building `packages/core`, with the reading chosen (AGENTS.md rule 9). The integrator or Yuri can overrule any of them.

## Q1. Where does a package declare its environment variables, and which packages are discovered?

**Design.** AGENTS.md rule 4: "`env.ts` exports a Zod schema". The parser holds no secrets and no database URL (7.7). F4 builds "discovery of routes, jobs, migrations and env" in the server; F2 builds "config with env schema discovery".

**Reading.** `src/env.ts`, exporting `env = defineEnv({ roles?, vars })`: one Zod schema per variable, each taking the raw string. A declaration names the roles that need it, edge and runner by default, so the parser is never asked for a secret. Only packages under `apps/` and `packages/` are discovered, because `phase0/src/env.ts` reads the phase 0 scripts' own environment and is never part of a role. Each variable has one owning package; a second declaration of the same name is an error. F2 gives the functions (`discoverEnv`, `checkEnv`); F4's server calls them at start.

## Q2. What `type` does a problem carry?

**Design.** 10.4: "RFC 9457 problem+json". Nothing names the `type` URIs or the error codes beyond the domain codes.

**Reading.** `urn:devresponse:voice:problem:<code>`, so Voice doesn't publish a page per error, plus a `code` member with the same code and, on a 422 from validation, `errors: [{ pointer, detail }]`. The codes are the domain codes (`DOMAIN_ERROR_HTTP_STATUS`) and the API's own: `unauthorized` 401, `rate_limited` 429, `precondition_failed` 412, `payload_too_large` 413, `not_implemented` 501 and `internal_error` 500. A 500 never repeats the error's message, which may hold anything. F4 may add codes here by change request.

## Q3. What does an ID look like?

**Design.** 10.4 "Format": "prefixed IDs (`con_`, `msg_`, `task_`…)". Contracts Q187: letters, digits, `_` and `-`, at most 128 characters.

**Reading.** `<prefix>_<ULID>`, the ULID in lowercase Crockford base32: 29 to 35 characters, sorted by creation time to the millisecond, with 80 random bits. The prefixes beyond the three the design names are chosen here (`ID_PREFIXES`), following the contracts' fakes where they use one (`call_`, `upl_`, `doc_`, `chk_`, `cred_`, `cns_`, `cmd_`, `svc_`).

## Q4. What does the logger redact, and who sets up OpenTelemetry?

**Design.** 13.4 asks for logs and traces; 12 keeps personal data out of places the deletion rules don't reach. W1-OPS's card has "OpenTelemetry setup".

**Reading.** Values under keys that name a secret are redacted at any depth; personal data is kept out by the rule that logs carry IDs and codes only, which a logger can't enforce. Core uses only `@opentelemetry/api`; registering the SDK and an exporter is W1-OPS's.

## Q5. Does the time zone check move to core?

**Design.** docs/briefs/F4.md: `assertPinnedTz()` "moves to F2's core package once that exists, by agreement with F2".

**Reading.** Not in this pull request. `toolchain/ci/test/tz.test.ts` (F1) compares `apps/server/src/tz.ts` with the toolchain's copy, so moving it changes F1's and F4's folders. F4 or the integrator can move it once both merge; core then exports it unchanged.
