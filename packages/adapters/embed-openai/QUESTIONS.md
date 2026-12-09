# Questions: OpenAI embedder (W1-SUPB)

Questions the design didn't answer while building the OpenAI adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `embed-openai`, `embed-cohere` and `embed-voyage` share these numbers.

### Q1. Where does the code the embedders share live?

**Design.** workspace-layout.json lets an adapter import only the contracts, `packages/core` and the test API.

**Reading.** Each embedder holds the same `src/http.ts` (JSON requests with a time limit, failure reading, batches, unit vectors). Moving it into a shared package needs a layout change by the integrator, offered as a change request.

**Change request (accepted in principle by the integrator, review of PR 30).** Add to `workspace-layout.json` `packages/adapters/embed-http`, `@devresponse/voice-adapter-embed-http`, owner W1-SUPB, kind `adapter`, holding `src/http.ts`; and add it (with `@devresponse/voice-adapter-s3-api`, see `storage-s3` QUESTIONS.md Q1) to the `adapter` kind's `internal` list. Once the layout has it, W1-SUPB moves the code there.

### Q2. What does an embedder do without its key?

**Design.** A fallback has no key until it is made Ready (7.4), and `bun run smoke` starts every role without one.

**Reading.** The OpenAI embedder reads no key itself. Unbound, it uses the operator's default from `byId('env:openai')`; if the resolver has none, each call fails as `auth`.

### Q3. What is `quota` at this vendor?

**Design.** Q6 and Q194: an exhausted quota or credit, or an unpaid or suspended account, is `quota` whatever the status; the body decides.

**Reading.** OpenAI's error `code` or `type` `insufficient_quota`, `billing_hard_limit_reached`, `billing_not_active` or `access_terminated`, or a 429 whose message says the quota is exceeded, is `quota`. Any other 429 is `rate_limited`.

### Q4. How long does a request wait, and does the adapter retry?

**Reading.** 30 seconds per request, and no retries inside the adapter: the failover (7.3) and the jobs' retries do, and a retry inside would hide failures from the breaker. A large batch is sent as consecutive requests, never in parallel, so one `embed` call can't take a whole minute's rate limit at once; a search query is a single request.

### Q5. How are batches sized when the vendor limits tokens?

**Reading.** OpenAI takes 2,048 inputs and 300,000 tokens a request. Characters stand in for tokens, at most 250,000 a request, which stays under the vendor's token limit unless the text averages more than about 1.2 tokens a character. A single text over the budget goes alone.

### Q6. What does a call that names no `inputType` embed as?

**Design.** Q10 and Q84 leave it open.

**Reading.** OpenAI's model embeds documents and queries alike, so `inputType` is ignored (Q10).

### Q7. What does `check` read?

**Design.** Q13: a read-only call with the bound credential.

**Reading.** `GET /v1/models/text-embedding-3-small` with the bound key: it fails as `auth` for a refused key and as `not_found` if the model is withdrawn.

### Q8. Is an overlong text truncated?

**Reading.** No: it is refused as `invalid_request`. OpenAI refuses inputs over its limit; Cohere (`truncate: NONE`) and Voyage (`truncation: false`) are asked to do the same, so no embedder silently embeds only the start of a text, and the three behave alike after a switch. The chunker's chunks are far below every model's limit (7.6).

### Q9. Who reports a refused organization key?

**Design.** 7.5: a refused organization key becomes invalid and its owners are alerted; Q6: an organization's exhausted quota opens its account's breaker at once. `CredentialResolver.reportFailure` does the first; W1-FAIL's `withFailover` records outcomes per account.

**Reading.** Not the adapter. It throws a `VendorError` (`auth` or `quota`) and keeps no state; the caller that knows the credential (W1-FAIL, recording on `healthAccountOf(credential)`) reports it. The adapter also doesn't send `OpenAI-Project`: the key alone selects its project, and a wrong project ID would turn a working key into a failure.
