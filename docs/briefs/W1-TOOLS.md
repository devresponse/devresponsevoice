# W1-TOOLS: Tool server

Wave 1, fourth batch. Ready: Wave 0 is merged, Check 0 passed, and what this package needs first is merged: the call token, its check on `/mcp` and `/tools/*` and the two declared routes (#93), and the services most tools call: facts and knowledge (W1-KNOW, #79 to #92), appointments, messages and caller verification (W1-APPT, #81 to #94). The call commands are W1-RUN's, built in the same batch, and consent and tasks are Wave 2's (W2-CONS, W2-TASK): use their fakes. Card: design section 20.5.

```text
You are building work package W1-TOOLS "Tool server" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-tools-<slug>, from main, one per pull request.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-TOOLS reads" in docs/briefs/W1-TOOLS.md; and
design sections 6.3 and 10.3 in docs/design/devresponse-voice-design.md.
Read nothing else of the design unless a question forces you to.
You own: modules/calls/tools/. Write nowhere else. Need a contract change? Open a contract change
request.
Build: the ToolDispatcher that src/domains/tool-dispatcher.ts describes, which runs one tool call in
one transaction as the organization and passes toolDispatcherContract on Bun and Node 24; the routes
/mcp (an MCP server over Streamable HTTP, a new server and transport per request) and /tools/{name},
which run after the call token check, refuse a tool the token doesn't name and a call that has
ended, and answer through the dispatcher; the 14 tools, served by the domain services through
toolHandlers.
Done when: each tool is tested through both routes with the service fakes; a token for one
organization can't read or change another organization's data; plus the definition of done in
AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in modules/calls/tools/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W1-TOOLS reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 60,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites") |
| `src/domains/tool-dispatcher.ts`; `toolDispatcherContract` in `src/suites/tool-dispatcher.ts`, with `src/suites/instance.ts`; `src/fakes/tool-dispatcher.ts` (`FakeToolDispatcher`, `FakeTransactionRunner`) and `test/tool-dispatcher.test.ts` | The dispatcher you build: its steps, gates and messages (`toolGate`, `TOOL_GATE_MESSAGES`, `TOOL_UNAVAILABLE_MESSAGE`, `toToolError`), when it commits, what it logs, and the reference the suite already passes |
| `src/tools.ts`: `TOOLS`, each tool's input and output schema, `ToolErrorSchema`, `verifyMethodAllowed` | The 14 tools' names, directions (10.3 Inbound and Outbound columns), schemas and errors |
| `CallContext` in `src/common.ts`; `CallTokenClaimsSchema` in `src/tokens.ts` | What the token names, and the context every service method takes |
| `KnowledgeService` in `src/domains/knowledge.ts`; `MessageService` in `src/domains/messages.ts`; `AppointmentService` and `CallerVerification` in `src/domains/appointments.ts`; `ConsentService` in `src/domains/consent.ts`; `CallCommands` in `src/domains/calls.ts`; `TaskService` in `src/domains/tasks.ts`; each with its fake in `src/fakes/` | The services the tools call (`ToolServices`): read the methods `toolHandlers` names, not the whole files |
| `QUESTIONS.md` entries Q21 to Q25, Q144, Q148, Q149, Q151, Q165, Q171 and Q259 | What an outbound call may read before it confirms its subject (Q21, open for Yuri: build to the catalog), time and slots (Q22), when an outbound call may transfer (Q23), a service's context and transaction (Q24), how an error reaches the model on each route (Q25), retried tool calls (Q144), a second command (Q148, Q149), the search cap (Q151), verifyCaller's order (Q165), commits and logs (Q171), and the call token's check (Q259) |

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `wp/w1-tools-<slug>` (AGENTS.md rule 8). A suggested order: the dispatcher with its suite; then `/tools/{name}`; then `/mcp`. The runner (W1-RUN) calls the dispatcher directly with client delegation, so export its factory as soon as its suite passes.
- **The folder doesn't exist yet.** `modules/calls/tools/` is `@devresponse/voice-tools`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db` and `packages/api-kit`, not their sources. It owns no table.
- **The routes are declared.** `mcpTools` (`POST /mcp`) and `runTool` (`POST /tools/{name}`) are in `packages/api-kit/src/catalog/calls.ts`; serve them from your `src/routes.ts` with the catalog's own route objects. The app checks the call token before your handler runs (`callTokenAuth`, api-kit `src/call-routes.ts`): 401 without a valid one, 503 when the server has no keys. Read the claims with `callToken(c)`. What is left to you: refuse a tool the token's `tools` claim doesn't name (403), and a token whose call has ended (6.3: "revoked when the call ends"; 401, as an expired token), both as problem+json, never as a tool error (Q25). Read the token's call as the organization on every request, before the dispatcher runs (Q259): `calls.ended_at` set means the token is revoked, and the same row gives the call's context. On `/mcp`, `tools/list` answers only the tools the token names, and a `tools/call` for any other is refused the same way.
- **The call's context.** Build `CallContext` from the token (`org`, `agent`, `call`, `direction`, `task`) and the call row: `phone` is the caller's number inbound (`calls.from_number`, null when withheld) and the callee's outbound (`calls.to_number`), and `keypad` is `can.keypadEvents` of the call's own engine, `adapter('voice.inbound', calls.engine)` inbound or `adapter('voice.outbound', calls.engine)` outbound, never of `adapterFor` (7.1 "Per call"). Every service gets the context after the transaction (Q24).
- **One transaction per tool, as the organization** (10.3). Open it with `withOrg` from the database in `services(c)`, for the token's organization only: the token names the organization, and nothing in the request may change it. The isolation test: a token for organization A, and rows of organization B with the same shapes, through every tool that reads or writes (AGENTS.md "Tenant isolation").
- **What each route answers** (Q25). `/tools/{name}`: HTTP 200 with the output, or with the `{ error: { code, message } }` object, as the body. `/mcp`: a success carries the output as `structuredContent` and as JSON text, and an error is a result with `isError: true` and one text block holding the error object as JSON, without `structuredContent`; publish each tool's `inputSchema` and `outputSchema`, from the contracts' schemas, and only the tools the token names. Phase 0 checks how each engine treats these (20.1 row 1): keep them in one place.
- **MCP.** A new server and a new stateless transport per request (the card): no session IDs, no server-sent stream held open, nothing kept between requests, so any edge copy can answer any call. Use the MCP TypeScript SDK, pinned exactly, on Bun and Node 24 alike; the web-standard `Request` and `Response` transport fits Hono. A JSON-RPC notification is answered 202 with no body, as the catalog declares. Bodies are capped by the call routes' default (`DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES`).
- **The services.** Reach every domain service through `domain(services, key)` with the keys `ToolServices` names (`knowledge`, `messages`, `appointments`, `verification`, `consent`, `calls`, `tasks`), and build the dispatcher's handlers with `toolHandlers`. Never construct another package's service (packages/api-kit README, "Reaching the database and other services"). Export a factory for the dispatcher, such as `createToolDispatcher({ services, inTransaction, logger })`: the integrator wires it as `domain(services, 'toolDispatcher')` (api-kit `DomainServices`) for the runner's client delegation, and your routes use the same instance.
- **Logging.** Every failure the model gets as `unavailable` is logged with its detail and the call's IDs (Q25, Q171); a tool's input and output are never logged, since they hold what callers said.
- **Tests on both runtimes.** Run them against Postgres 18 (packages/db README, "Testing"), with the domain services' fakes. Each tool through `/tools/{name}` and through `/mcp`, with a real signed token from api-kit's `createCallTokens` and a made-up key built at run time (`CALL_TOKEN_KEYS` format, api-kit README).
- **Made-up secrets in tests.** The secret scan reads every commit of a pull request, and a branch can't be force-pushed to drop one, so a flagged commit means a new branch. Build any made-up key or token at run time from short parts. Use only fictional numbers (`+1 NPA 555 01xx`).
- **Required settings.** A variable your `env.ts` makes required fails the smoke, roles and image checks until `apps/server/check-env.json` has a made-up value for it, which only the integrator can add. You shouldn't need one: the keys are api-kit's `CALL_TOKEN_KEYS`.
