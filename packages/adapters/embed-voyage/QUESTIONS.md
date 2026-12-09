# Questions: Voyage embedder (W1-SUPB)

Questions the design didn't answer while building the Voyage adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `embed-openai`, `embed-cohere` and `embed-voyage` share these numbers.

### Q1. Where does the code the embedders share live?

**Design.** workspace-layout.json lets an adapter import only the contracts, `packages/core` and the test API.

**Reading.** Each embedder holds the same `src/http.ts` (JSON requests with a time limit, failure reading, batches, unit vectors). Moving it into a shared package needs a layout change by the integrator, offered as a change request.

**Change request (accepted in principle by the integrator, review of PR 30).** Add to `workspace-layout.json` `packages/adapters/embed-http`, `@devresponse/voice-adapter-embed-http`, owner W1-SUPB, kind `adapter`, holding `src/http.ts`; and add it (with `@devresponse/voice-adapter-s3-api`, see `storage-s3` QUESTIONS.md Q1) to the `adapter` kind's `internal` list. Once the layout has it, W1-SUPB moves the code there.

### Q2. What does an embedder do without its key?

**Design.** A fallback has no key until it is made Ready (7.4), and `bun run smoke` starts every role without one.

**Reading.** `VOYAGE_API_KEY` is optional. Without it the embedder is still built, and every call fails as `auth`, naming the variable, so the API check shows what to set.

### Q3. What is `quota` at this vendor?

**Design.** Q6 and Q194: an exhausted quota or credit, or an unpaid or suspended account, is `quota` whatever the status; the body decides.

**Reading.** Voyage's errors reference names no status for an account that can't pay. A 402, or any 4xx whose message speaks of a payment method, billing, insufficient credit or a quota, is `quota`; a plain 429 is `rate_limited`. The fake plans `quota` as a 403 asking for a payment method. *(Verify the real form on the sandbox.)*

### Q4. How long does a request wait, and does the adapter retry?

**Reading.** 30 seconds per request, and no retries inside the adapter: the failover (7.3) and the jobs' retries do, and a retry inside would hide failures from the breaker. A large batch is sent as consecutive requests, never in parallel, so one `embed` call can't take a whole minute's rate limit at once; a search query is a single request.

### Q5. How are batches sized when the vendor limits tokens?

**Reading.** Voyage takes 1,000 texts and, for voyage-3.5, 320,000 tokens a request. Characters stand in for tokens, at most 250,000 a request, which stays under the vendor's token limit unless the text averages more than about 1.2 tokens a character. A single text over the budget goes alone.

### Q6. What does a call that names no `inputType` embed as?

**Design.** Q10 and Q84 leave it open.

**Reading.** A document: Voyage's `document`, which prepends Voyage's document prompt. Stored vectors are documents, and a query always says so. `query` is `query`. Voyage's own default (`null`, no prompt) is never sent, so documents and queries are always embedded the way Voyage pairs them.

### Q7. What does `check` read?

**Design.** Q13: a read-only call with the bound credential.

**Reading.** Voyage has no model endpoint. `GET /v1/files` lists the account's batch files: read-only, and it checks the key. *(Verify on the sandbox that a key without batch access is not refused there.)*

### Q8. Is an overlong text truncated?

**Reading.** No: it is refused as `invalid_request`. OpenAI refuses inputs over its limit; Cohere (`truncate: NONE`) and Voyage (`truncation: false`) are asked to do the same, so no embedder silently embeds only the start of a text, and the three behave alike after a switch. The chunker's chunks are far below every model's limit (7.6).
