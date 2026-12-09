# packages/tools

`@devresponse/voice-tools` (W1-TOOLS; design 6.3, 10.3): the tool server. Every tool call an agent makes, on every engine, goes through one `ToolDispatcher`: over MCP at `POST /mcp`, over HTTPS at `POST /tools/{name}`, and directly from the runner with client delegation (4.3: "The 14 tools are the same functions either way"). It owns no table.

| Path | What |
| --- | --- |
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

## Answers and logs

`call` never rejects: the answer is the tool's output, or the `{ error: { code, message } }` the model reads (contracts Q25). A failure nobody can act on (a service error that isn't a `DomainError`, a transaction that can't open, a read of the gates' facts or a commit that throws, an output that fails its schema) reaches the model as `unavailable` with `TOOL_UNAVAILABLE_MESSAGE`, and is logged at `error` with its detail and the call's IDs (`org_id`, `agent_id`, `call_id`, `task_id`, `direction`, `tool`, `stage`). A `DomainError` a service throws is logged at `info` with its code only. A tool's input and output, and the caller's number, are never logged (QUESTIONS.md Q1).

## Tests

`bun test packages/tools` and `node toolchain/testing/src/run-node.ts packages/tools`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The contract suite runs twice: over the contracts' `FakeTransactionRunner`, and over real transactions as the organization, where a failed commit really rolls back.
