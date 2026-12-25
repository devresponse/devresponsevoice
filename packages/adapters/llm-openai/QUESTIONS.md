# Questions: OpenAI text model (W1-SUPA)

Questions the design didn't answer while building the OpenAI adapter of LLM jobs, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them.

### Q1. Where does the code the adapters share live?

**Design.** workspace-layout.json lets an adapter import only the contracts, `packages/core` and the test API.

**Reading.** `email-ses`, `email-postmark`, `llm-openai` and `llm-anthropic` each hold the same `src/http.ts` (JSON requests with a time limit, failure reading), as W1-SUPB's embedders hold theirs (embed-openai QUESTIONS.md Q1). Moving it into a shared package needs a layout change by the integrator.

### Q2. Which model runs LLM jobs by default? *(for Yuri)*

**Design.** 7.1 "LLM jobs: OpenAI" names no model; the jobs are short summaries and translations.

**Reading.** `gpt-6-luna`, OpenAI's cheapest current model for high-volume work in December 2026 ($0.10 / $0.50 per million input / output tokens). `OPENAI_TEXT_MODEL` changes it without a deploy of code.

**Decided** (Yuri, 9 December 2026, item 14 of the open decisions after Wave 1): `gpt-6-luna`.

### Q3. What happens to `temperature` on a model that refuses it?

**Design.** `TextRequest.temperature`: "0 for repeatable output". The suite checks the vendor receives it.

**Reading.** OpenAI's reasoning models take `temperature` only with reasoning effort `none`, and refuse it otherwise with a 400. The adapter sends `reasoning: { effort: 'none' }` (`OPENAI_TEXT_REASONING_EFFORT`; `omit` for a model that takes no reasoning setting) and the request's `temperature`. If the model still refuses `temperature` (a 400 naming it), the adapter sends the same request once more without it and leaves it out from then on, logging a warning: the job runs, a little less repeatably. Retrying on our own 400 is not a retry of a vendor failure, so the breaker sees nothing. *(Verify on the sandbox that `gpt-6-luna` takes `temperature` with effort `none`.)*

### Q4. How is `format: 'json'` sent?

**Design.** Contracts Q85: `json` asks for one JSON object; the caller validates.

**Reading.** The Responses API's `text.format: { type: 'json_object' }`, which refuses a request whose input never says "JSON". So the adapter adds a developer message, `OPENAI_JSON_INSTRUCTION`, before the prompt; the caller's system prompt and prompt are sent unchanged. No schema: the interface has none.

### Q5. Does OpenAI keep the jobs' text?

**Reading.** Every request sends `store: false`, so callers' words stay out of OpenAI's stored responses (12: retention is ours). Only the purpose, the model, who paid and the token counts are logged; never the prompt or the reply.

### Q6. How long does a request wait, and does the adapter retry?

**Reading.** A completion waits its request's `timeoutMs`, a check 10 seconds. No retries inside the adapter beyond Q3's: the failover (7.3) and the jobs' retries do, and a retry inside would hide failures from the breaker.

### Q7. What does a `maxOutputTokens` below OpenAI's minimum do?

**Reading.** OpenAI refuses `max_output_tokens` below 16 with a 400, which the adapter reports as `invalid_request`. It doesn't raise the number for the caller: a limit is the caller's to set.

### Q8. How much does the chat model reason, and what does that do to the token limit?

**Design.** 21.1: the first word soon, and answers from the facts it is given.

**Reading (integrator, 25 December 2026).** Effort `low`, the least that `gpt-6.2-sol` takes: its model page says the API refuses `none`. The Responses API counts reasoning in `max_output_tokens`, so the adapter asks for 1,000 tokens above the caller's limit (`OPENAI_REASONING_TOKENS`); the caller's limit is then what the answer may use, or a little more when the model reasons less. The chat keeps its answers short by its instructions, not by this limit. `OPENAI_CHAT_REASONING_EFFORT` changes the effort, and `none` or `omit` adds nothing. *(Verify the time to the first word on the sandbox.)*
