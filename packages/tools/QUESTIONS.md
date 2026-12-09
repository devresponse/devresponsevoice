# Questions: W1-TOOLS (tool server)

Questions the design and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. What does the dispatcher log besides the failures answered `unavailable`?

Contracts Q171 leaves the logging of answers the model can act on to the implementation, and names no logger.

Reading: the server's logger (`@devresponse/voice-core`). A failure answered `unavailable` is logged at `error` with its detail and the call's IDs. A `DomainError` a service threw is logged at `info` with its code only, never its message, which a service may word from what the caller said. Gate refusals, tools not offered and invalid input are not logged: they are the catalog working, and an engine retrying a refused tool would flood the log. Nothing logs a tool's input, output or the caller's number.
