# packages/connector

`@devresponse/voice-connector` (W2-MCP; design 10.11): run DevResponse Voice from Claude. Two MCP servers on Voice's own origin, over the same API as every other client. The Voice UI stays as the backup, and as the only place where a secret is entered.

| Connector | Address | For |
| --- | --- | --- |
| Organization | `<VOICE_PUBLIC_ORIGIN>/mcp/voice` | One organization's calls, messages, appointments, agents, knowledge, chat, contacts and settings |
| Operator | `<VOICE_PUBLIC_ORIGIN>/mcp/operator` | The platform: health, customers, vendors, jobs, costs |

It isn't the tool server of calls (`POST /mcp`, modules/calls/tools), which the voice engines use with a call's own token.

## What's here

| Path | What |
| --- | --- |
| `src/connector.ts` | The HTTP side: the metadata an app finds the sign-in from (RFC 9728), the 401 that sends it there, and one stateless MCP server per request |
| `src/sign-in.ts` | The app's token checked against the kit's keys, and exchanged at the kit for a Voice token |
| `src/tools.ts` | The tools: names, descriptions, and the API operations each can run; what only the Voice UI does, and what no tool runs, with the reasons |
| `src/operations.ts` | The operations, read from the OpenAPI document |
| `src/server.ts` | `tools/list` and `tools/call`, previews and the server's instructions |
| `src/steps.ts` | A step as a request to the API, `addTextDocument`, confirmation codes |
| `src/results.ts` | Fitting an answer into what an app takes from one call |

`apps/server/src/connector.ts` puts it in front of the edge's API. It has no table and no setting of its own.

## How a call works

1. Claude sends the token the person approved for this connector. The token must be the kit's, for exactly this connector's address. It is no token for `/v1`.
2. The kit exchanges it for a Voice token with the person's own permissions in one organization (contracts `spec/kit-token.json`, rules 9 to 13). It is kept until a minute before it ends.
3. Each step of the tool becomes one request to the API in this process, with that token. So permissions, validation, limits, idempotency and the audit log are the API's, and the audit log names the approval (`connected_app:…`).
4. The results come back as one JSON text.

## Rules the tools follow

- **Few tools, many actions.** A tool takes up to 10 `steps`, each an API operation by its ID with its fields. A read tool that can has steps of its own when called with none. This keeps the number of calls down, since Claude's apps pause a long run of them.
- **Generated fields.** Fields, limits and permissions come from the API's own document, so they can't differ from it. A tool lists only what is built, and says what isn't.
- **Only what the person may do.** `tools/list` leaves out tools their role doesn't allow, and every changing tool when they approved reading only.
- **Checked whole, before anything runs.** One mistyped field in one step stops them all.
- **Agreement for what can't be taken back.** Deleting, buying, calling, suspending, switching a vendor and replacing the week's hours first answer a preview with a code. The same call with the code does it, within 10 to 20 minutes, for the same person, organization and steps only.
- **Nothing twice.** A changing tool takes an `idempotency_key`; repeating the call repeats the API's first answer.
- **Never a secret.** Vendor keys, a messaging app's key, a new webhook (its signing secret is shown once) and a contact's PIN are done in the Voice UI. The tools don't take them and give the link.
- **At most 40,000 characters an answer.** A longer one is shortened, and says how to read on.
- **Words of callers and visitors are data.** Answers that hold them say so.

## Adding an operation

Name it in one tool's `actions`, in `UI_ONLY` or in `NOT_FOR_TOOLS`: `test/coverage.test.ts` fails until it is. Then call it in `apps/server/test/connector.test.ts`, whose last test fails until every action a tool offers was called.

## Tests

- `bun test packages/connector`: coverage, names, hints, sizes, secrets, and shortening.
- `bun test apps/server/test/connector.test.ts` (needs Postgres, packages/db README): the official MCP client against the assembled edge and runner. It calls every action, and tests the sign-in, permissions, organizations and confirmation.
- `bun apps/server/test/connector-try.ts`: a Voice with made-up data on this computer, to connect Claude Code to by hand.
