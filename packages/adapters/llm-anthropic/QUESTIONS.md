# Questions: Anthropic text model (W1-SUPA)

Questions the design didn't answer while building the Anthropic adapter of LLM jobs, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them.

### Q1. Where does the code the adapters share live?

**Reading.** As llm-openai QUESTIONS.md Q1: each W1-SUPA adapter holds the same `src/http.ts`.

### Q2. What does the model do without its key?

**Design.** A fallback has no key until it is made Ready (7.4), and `bun run smoke` starts every role without one.

**Reading.** `ANTHROPIC_API_KEY` is optional. Without it the model is still built, and every call, `check` included, fails as `auth`, naming the variable, so the API check shows what to set.

### Q3. Which model runs LLM jobs by default? *(for Yuri)*

**Design.** 7.1 "LLM jobs: Anthropic" names no model; the jobs are short summaries and translations.

**Reading.** `claude-haiku-5-5`, Anthropic's fastest and cheapest current model in December 2026 (from $0.10 / $0.50 per million input / output tokens), built for high-volume tasks. `ANTHROPIC_TEXT_MODEL` changes it.

**Decided** (Yuri, 9 December 2026, item 14 of the open decisions after Wave 1): `claude-haiku-5-5`, as the fallback.

### Q4. How is `format: 'json'` sent?

**Design.** Contracts Q85: `json` asks for one JSON object; the caller validates.

**Reading.** The Messages API has no JSON mode without a schema, and the interface has none. The adapter adds a system block of its own, `ANTHROPIC_JSON_INSTRUCTION`, after the caller's system prompt, and unwraps a reply that is one Markdown code fence and nothing else. Anything else is returned as it is, for the caller to validate. Assistant prefill is not used: current models refuse it.

### Q5. What is `quota` at this vendor?

**Design.** Q6 and Q194: an exhausted quota or credit, or an unpaid or suspended account, is `quota` whatever the status; the body decides.

**Reading.** A `billing_error`, or any 4xx whose message speaks of a credit balance, billing or a quota, such as the 400 `invalid_request_error` "Your credit balance is too low…", is `quota`. A `rate_limit_error` (429) is `rate_limited`; `overloaded_error` (529) and other 5xx are `unavailable`; 401 and 403 are `auth`. *(Verify the spent-credit answer on the sandbox.)*

### Q6. What happens to `temperature` on a model that refuses it?

**Design.** `TextRequest.temperature`: "0 for repeatable output". The suite checks the vendor receives it.

**Reading.** Anthropic's newer models refuse sampling settings other than their defaults with a 400 that names `temperature`, and the model pages say to omit them. The adapter sends the request's `temperature`; if the model refuses it, it sends the same request once more without it and leaves it out from then on, logging a warning. *(Verify on the sandbox whether `claude-haiku-5-5` takes `temperature: 0`.)*

### Q7. Does adaptive thinking take the output budget? *(verify)*

**Reading.** `claude-haiku-5-5` thinks adaptively by default, and its thinking counts against `max_tokens`. The adapter sends no thinking setting and returns only the text blocks, possibly empty when the budget ran out. If the sandbox shows short jobs coming back empty, a follow-up sends `thinking: { type: 'disabled' }` where the Models API says the model accepts it.

### Q8. How long does a request wait, and does the adapter retry?

**Reading.** A completion waits its request's `timeoutMs`, a check 10 seconds. No retries inside the adapter beyond Q6's: the failover (7.3) and the jobs' retries do.

### Q9. How does the chat model think, and on which model?

**Design.** 21.1: Anthropic is the coded fallback of `llm.chat`.

**Reading (integrator, 25 December 2026).** `claude-haiku-5-5`, as the text model: it answers fast and costs a twentieth of OpenAI's Sol. It thinks by default at effort `medium`, and thinking counts in `max_tokens`, so the adapter asks for effort `low`, which every current Claude model takes (turning thinking off isn't: newer Opus and Sonnet models refuse it), and for 1,000 tokens above the caller's limit. No `temperature`: the model refuses any but its default. A stop reason of `refusal` is reported as refused, not as a failure.
