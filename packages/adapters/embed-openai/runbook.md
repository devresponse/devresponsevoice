# Runbook: packages/adapters/embed-openai

OpenAI `text-embedding-3-small` is the live embedder (7.1). A switch of embedder re-embeds into a new index generation in the background; keyword search answers meanwhile (7.6).

## The API check fails with `auth`

1. An organization's key: W1-CRED marks it invalid and alerts its owners; its work uses the operator's default meanwhile (7.5).
2. The operator's default: check `OPENAI_API_KEY` in the hosting platform's secret store and in the OpenAI project, rotate it, and redeploy.

## `quota`

The account's quota or credit is exhausted, or it is unpaid. On the platform account it counts toward the breaker, which switches embeddings to the next adapter (7.3). Top up or fix billing in the vendor's dashboard; switching back is manual.

## `rate_limited`

Too many requests or tokens a minute. It never opens a breaker; jobs retry with backoff. Persistent: ask the vendor for a higher limit, or lower the embedding jobs' concurrency.

## `invalid_request` on documents

A text is longer than the model takes (it is refused, not truncated: QUESTIONS.md Q8). The chunker's chunks are far shorter, so look for a chunk that wasn't split.

## Running the contract suite on the live API

See the README, "Running the suite on a sandbox". Use a test key with a spending cap.
