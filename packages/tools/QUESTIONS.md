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
