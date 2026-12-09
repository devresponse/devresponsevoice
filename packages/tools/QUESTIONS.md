# Questions: W1-TOOLS (tool server)

Questions the design and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. What does the dispatcher log besides the failures answered `unavailable`?

Contracts Q171 leaves the logging of answers the model can act on to the implementation, and names no logger.

Reading: the server's logger (`@devresponse/voice-core`). A failure answered `unavailable` is logged at `error` with its detail and the call's IDs. A `DomainError` a service threw is logged at `info` with its code only, never its message, which a service may word from what the caller said. Gate refusals, tools not offered and invalid input are not logged: they are the catalog working, and an engine retrying a refused tool would flood the log. Nothing logs a tool's input, output or the caller's number.

## Q2. Which tokens count as revoked?

6.3 says a token "is revoked when the call ends", and contracts Q259 has the tool server read the token's call as the organization on every request. It doesn't say what to do when the call can't be read, or when the row disagrees with the token.

Reading: all of these are a 401 problem, as an expired token: `calls.ended_at` set; no row with the token's call ID in the token's organization (another organization's call, which row-level security hides, or a deleted call); and a row whose agent, direction or, outbound, task isn't the token's. Each is logged at `info` with the reason and the token's organization and call IDs. A row for a call that never answered is still live: only `ended_at` ends it.

## Q3. What is the body of `/tools/{name}`?

10.3 serves `POST /tools/{name}` with the tool's input, without saying how an engine sends no arguments or what a body that isn't JSON gets.

Reading: the body is the tool's input as a JSON object. An empty body (or only whitespace) is no arguments, `{}`, as MCP's missing `arguments` is (contracts ToolDispatcher.call). A body that isn't JSON is passed to the dispatcher as its text, so it is answered `invalid_input` from the tool's schema like any input that isn't an object, after the dispatcher's own checks. The content type isn't checked. Phase 0 shows whether an engine wraps its arguments (20.1 row 1); `src/input.ts` is the one place that would change.

## Q4. Where does an inbound call's `keypad` come from when its engine isn't coded?

The brief: `keypad` is `can.keypadEvents` of `adapter('voice.inbound', calls.engine)`. `adapter` answers null for an ID no adapter has.

Reading: no keypad, so verifyCaller's `pin` is refused and the agent uses `text_code` (contracts Q21): the conservative side, since a keypad that isn't reported would put the digits in the transcript.

## Q5. Which MCP SDK, and which protocol versions?

The brief asks for the MCP TypeScript SDK, pinned exactly, a new server and stateless transport per request, and no stream held open. The SDK's v2 line (`@modelcontextprotocol/server`) serves both the 2025-era protocol (`initialize`, up to 2025-11-25) and the 2026-07-28 revision (per-request envelope), and depends only on Zod and the OpenTelemetry API; v1 (`@modelcontextprotocol/sdk`) pulls Express and more into the image.

Reading: `@modelcontextprotocol/server` 2.4.0 (2.5.0 is younger than the install's 24-hour minimum). A 2025-era request gets a new low-level `Server` on a new `WebStandardStreamableHTTPServerTransport` with no session ID generator and JSON answers; a 2026-07-28 request gets the SDK's `createMcpHandler` with the same server factory, `legacy: 'reject'` (that leg never sees 2025-era traffic), JSON answers, no keep-alive and no subscriptions (`maxSubscriptions: 0`, and no capability but `tools`). Phase 0 shows which version each engine's client speaks (20.1 row 1); both are served until then.

## Q6. How is a `tools/call` the token doesn't allow refused on `/mcp`?

The brief: refused "the same way" as on `/tools/{name}`, a 403 problem, never a tool error. A JSON-RPC body can be a batch.

Reading: the route reads the body before any MCP server is made; when any `tools/call` in it (one message or a batch) names a tool the token's `tools` claim doesn't, or names none, the whole request is a 403 problem and nothing in it runs. A name that is no tool is refused the same way, since no token names it. The server's own `tools/call` handler checks again and answers `not_allowed` as a tool error if a request ever reaches it another way.

## Q7. What does `voice.tool.duration` measure?

13.4 sets "tool answer: p95 under 800 ms"; contracts METRICS (Q269) defines `voice.tool.duration` by `tool` and `outcome`, recorded by the dispatcher.

Reading: one data point per `ToolDispatcher.call`, from its arrival in `call` to its answer, timed with `performance.now()`. `ok` when the answer is the output; `error` for every other answer: a tool not offered, invalid input, a gate's refusal, a service's refusal and `unavailable`, those answered before any transaction included. The name goes to the helper as received, so a name that is no tool is recorded as `other`. The time before the dispatcher (the token check and reading the call on the routes, the MCP handshake) is not in it: that is the routes', and the runner calls the dispatcher directly. A metrics call that throws changes no answer.
