# modules/calls/tools

`@devresponse/voice-tools` (W1-TOOLS; design 6.3, 10.3): the tool server. Every tool call an agent makes, on every engine, goes through one `ToolDispatcher`: over MCP at `POST /mcp`, over HTTPS at `POST /tools/{name}`, and directly from the runner with client delegation (4.3: "The 14 tools are the same functions either way"). It owns no table.

| Path | What |
| --- | --- |
| `src/routes.ts` | `POST /tools/{name}` and `POST /mcp`, served with the catalog's route objects after api-kit's call token check. |
| `src/call-context.ts` | On every request, before the dispatcher: reads the token's call as its organization, refuses a token whose call has ended (401) or a tool the token doesn't name (403), and builds the `CallContext` (the other party's number from the call row; `keypad` from the call's own engine, `adapter('voice.inbound', calls.engine)`). |
| `src/mcp.ts` | The MCP server: a new low-level `Server` per request with only tools (`tools/list` for the token's tools, `tools/call` through the dispatcher), served on a new stateless transport for 2025-era requests or the SDK's per-request handler for 2026-07-28 ones, always answering JSON (QUESTIONS.md Q5). The transport part is api-kit's `serveMcp`, shared with packages/connector. |
| `src/answers.ts` | How a tool's answer reaches the engine on each route, in one place for phase 0 (contracts Q25). |
| `src/input.ts` | A `/tools/{name}` body as the tool's input (QUESTIONS.md Q3). |
| `src/dispatcher.ts` | `createToolDispatcher`, the contracts' `ToolDispatcher` (contracts `src/domains/tool-dispatcher.ts`): the direction and the input checked before anything is read, then one transaction as the organization in which the gates read the call's verification and task, the service method `toolHandlers` names runs, and its output is checked before the commit. `orgTransactions(db)` is the runner over `withOrg`. |

## Wiring (apps/server)

One dispatcher per process, over the tool services the server has wired (contracts `ToolServices`), registered as `toolDispatcher` for the routes and the runner's client delegation:

```ts
import { domain } from '@devresponse/voice-api-kit';
import { createToolDispatcher, orgTransactions } from '@devresponse/voice-tools';

services.domains.toolDispatcher = createToolDispatcher({
  services: {
    knowledge: domain(services, 'knowledge'),
    messages: domain(services, 'messages'),
    appointments: domain(services, 'appointments'),
    verification: domain(services, 'verification'),
    consent: domain(services, 'consent'), // W2-CONS: a fake or a stub until then
    calls: domain(services, 'calls'), // W1-RUN's CallCommands
    tasks: domain(services, 'tasks'), // W2-TASK: a fake or a stub until then
  },
  inTransaction: orgTransactions(services.db),
  logger: services.logger.child({ component: 'tools' }),
});
```

## The routes

Both run after api-kit's `callTokenAuth` (401 without a valid token, 503 without `CALL_TOKEN_KEYS`). Then, on every request: the token's call is read as the token's organization, and a call that has ended, can't be read, or doesn't match the token's agent, direction or task is a 401 problem (6.3 "revoked when the call ends"; QUESTIONS.md Q2); a tool the token's `tools` claim doesn't name is a 403 problem. Neither is ever a tool error (contracts Q25). Each answers through `domain(services, 'toolDispatcher')`, the instance the server wired:

| Route | Answers |
| --- | --- |
| `POST /tools/{name}` | HTTP 200 with the tool's output, or with the `{ error: { code, message } }` object, as the body. A name that is no tool is a 422 from the catalog's path schema. |
| `POST /mcp` | JSON-RPC over Streamable HTTP, as JSON, never an event stream, with no session ID. `initialize` offers tools only; `tools/list` answers the tools the token names, in the catalog's order, with `inputSchema` and `outputSchema` from the contracts' schemas (`z.toJSONSchema`, `io: 'input'` and `'output'`); a `tools/call` answers the output as `structuredContent` and as JSON text, or an error as `isError: true` with one text block holding the error object and no `structuredContent`. A notification is a 202 with no body. A `tools/call`, alone or in a batch, for a tool the token doesn't name is a 403 problem before anything runs (Q6). |

## Answers and logs

`call` never rejects: the answer is the tool's output, or the `{ error: { code, message } }` the model reads (contracts Q25). A failure nobody can act on (a service error that isn't a `DomainError`, a transaction that can't open, a read of the gates' facts or a commit that throws, an output that fails its schema) reaches the model as `unavailable` with `TOOL_UNAVAILABLE_MESSAGE`, and is logged at `error` with its detail and the call's IDs (`org_id`, `agent_id`, `call_id`, `task_id`, `direction`, `tool`, `stage`). A `DomainError` a service throws is logged at `info` with its code only. A tool's input and output, and the caller's number, are never logged (QUESTIONS.md Q1).

Every call records one data point of `voice.tool.duration` (13.4 "tool answer: p95 under 800 ms"; contracts METRICS), by `tool` and `outcome` (`ok` or `error`), from its arrival in `call` to its answer (QUESTIONS.md Q7).

## Tests

`bun test modules/calls/tools` and `node toolchain/testing/src/run-node.ts modules/calls/tools`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The MCP server is `@modelcontextprotocol/server`, pinned exactly; the tests talk to it raw and through `@modelcontextprotocol/client`, in both protocol eras. `test/tool-suite.ts` runs each of the 14 tools, the token's refusals and the isolation between two organizations through each route (`tools-http.test.ts`, `tools-mcp.test.ts`), with real signed tokens, the calls in the test database and the contracts' service fakes. The contract suite runs twice: over the contracts' `FakeTransactionRunner`, and over real transactions as the organization, where a failed commit really rolls back.
