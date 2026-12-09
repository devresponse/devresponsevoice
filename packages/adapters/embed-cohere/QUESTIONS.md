# Questions: Cohere embedder (W1-SUPB)

Questions the design didn't answer while building the Cohere adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `embed-openai`, `embed-cohere` and `embed-voyage` share these numbers.

### Q1. Where does the code the embedders share live?

**Decided** (design 20.2 and 20.5, Yuri, 9 December 2026; design PR #67). In `packages/adapters/embed-http` (`@devresponse/voice-adapter-embed-http`, owned by W1-SUPB): JSON requests with a time limit, failure reading, batches and unit vectors, tested once there. It is not an adapter of its own. Until the decision, each embedder held a copy (review of PR 30).

### Q2. What does an embedder do without its key?

**Design.** A fallback has no key until it is made Ready (7.4), and `bun run smoke` starts every role without one.

**Reading.** `COHERE_API_KEY` is optional. Without it the embedder is still built, and every call fails as `auth`, naming the variable, so the API check shows what to set.

### Q3. What is `quota` at this vendor?

**Design.** Q6 and Q194: an exhausted quota or credit, or an unpaid or suspended account, is `quota` whatever the status; the body decides.

**Reading.** Cohere's errors reference answers a billing limit with 402, which is `quota`. A 429 whose message speaks of a monthly limit, billing, a payment method or credit is `quota` too; any other 429 (a trial key's per-minute limit) is `rate_limited`.

### Q4. How long does a request wait, and does the adapter retry?

**Reading.** 30 seconds per request, and no retries inside the adapter: the failover (7.3) and the jobs' retries do, and a retry inside would hide failures from the breaker. A large batch is sent as consecutive requests, never in parallel, so one `embed` call can't take a whole minute's rate limit at once; a search query is a single request.

### Q5. How are batches sized when the vendor limits tokens?

**Reading.** Cohere takes 96 texts a request and documents no total. Characters stand in for tokens, at most 250,000 a request, which stays under the vendor's token limit unless the text averages more than about 1.2 tokens a character. A single text over the budget goes alone.

### Q6. What does a call that names no `inputType` embed as?

**Design.** Q10 and Q84 leave it open.

**Reading.** A document: `search_document`. Stored vectors are documents, and a query always says so. `query` is `search_query`.

### Q7. What does `check` read?

**Design.** Q13: a read-only call with the bound credential.

**Reading.** `GET /v1/models/embed-v4.0` (Cohere's "Get a model"), which embeds nothing.

### Q8. Is an overlong text truncated?

**Reading.** No: it is refused as `invalid_request`. OpenAI refuses inputs over its limit; Cohere (`truncate: NONE`) and Voyage (`truncation: false`) are asked to do the same, so no embedder silently embeds only the start of a text, and the three behave alike after a switch. The chunker's chunks are far below every model's limit (7.6).
