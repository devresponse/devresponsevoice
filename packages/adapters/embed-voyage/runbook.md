# Runbook: packages/adapters/embed-voyage

Voyage AI `voyage-3.5` is an embeddings fallback (7.1). A switch of embedder re-embeds into a new index generation in the background; keyword search answers meanwhile (7.6).

## The API check fails with `auth`

1. The message names `VOYAGE_API_KEY`: set it in the hosting platform's secret store for the edge and the runner, and redeploy. A fallback has no key until it is made Ready (7.4).
2. Otherwise the key was refused: create a new one in the vendor's dashboard, save it, redeploy, then revoke the old one.

## `quota`

The account's quota or credit is exhausted, or it is unpaid. On the platform account it counts toward the breaker, which switches embeddings to the next adapter (7.3). Top up or fix billing in the vendor's dashboard; switching back is manual.

## `rate_limited`

Too many requests or tokens a minute. It never opens a breaker; jobs retry with backoff. Persistent: ask the vendor for a higher limit, or lower the embedding jobs' concurrency.

## `invalid_request` on documents

A text is longer than the model takes (it is refused, not truncated: QUESTIONS.md Q8). The chunker's chunks are far shorter, so look for a chunk that wasn't split.

## Running the contract suite on the live API

See the README, "Running the suite on a sandbox". Use a test key with a spending cap.
