# packages/adapters/embed-cohere

`@devresponse/voice-adapter-embed-cohere` (W1-SUPB; design 7.1, 7.6): Cohere `embed-v4.0` at 1024 dimensions, an embeddings fallback (7.1), as the contracts' `Embedder`, registered under the ID `cohere` with the fingerprint `cohere:embed-v4.0:1024`. Its `vendor` is `null`: it runs on the platform's key and ignores any binding (Q17).

| Path | What |
| --- | --- |
| `src/index.ts` | The embedder and `createCohereEmbedder` |
| `src/env.ts` | `COHERE_API_KEY` |
| `test/fake-cohere.ts` | An HTTP-level fake of the vendor's API, built from its API reference |
| `test/cohere.test.ts` | `embedderContract` against the fake with every feature, plus the adapter's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

Requests, failures, batches and unit vectors go through [`packages/adapters/embed-http`](../embed-http/README.md), which the three embedders share (QUESTIONS.md Q1).


- Sends 1024 as the output dimension, and scales every vector to unit length (contracts Q82).
- Splits any number of texts into requests of at most 96 texts, one after another, and returns the vectors in the order of the texts (Q83; QUESTIONS.md Q5).
- `inputType` maps to `search_document` and `search_query`; a call that names neither is a document (QUESTIONS.md Q6).
- Refuses an overlong text rather than embed its start alone (QUESTIONS.md Q8).
- `check` is `GET /v1/models/embed-v4.0`: it embeds nothing (13.4).
- Failures are `VendorError`s: an exhausted quota or unpaid account is `quota` whatever the status, a plain 429 `rate_limited`, 401 and 403 `auth`, 5xx and network errors `unavailable`, no answer within 30 seconds `timeout` (Q6, Q194; QUESTIONS.md Q3, Q4).

## Settings

`COHERE_API_KEY` (src/env.ts), for the edge (search queries during calls) and the runner (documents), never the parser. It is optional, so every role starts without it (`bun run smoke`); until it is set, every call fails as `auth`, naming it (QUESTIONS.md Q2).

## Wiring

The integrator registers the factory in `apps/server` (packages/jobs README, "The adapter lookup"):

```ts
import { createCohereEmbedder } from '@devresponse/voice-adapter-embed-cohere';

const cohere = createCohereEmbedder(); // reads COHERE_API_KEY once
const adapters = { embeddings: { cohere: () => cohere } /* , … */ };
```

## Testing

`bun test packages/adapters/embed-cohere` and `node toolchain/testing/src/run-node.ts packages/adapters/embed-cohere`. No key or network is needed: the embedder sends every request to `test/fake-cohere.ts` through its `fetch` option; the fake checks the platform key on every request. Every feature of the suite runs; none is skipped.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against the real API from a shell that holds a test key:

```sh
COHERE_API_KEY=... bun test ./packages/adapters/embed-cohere/test/sandbox.ts
```

A live account can't fail on demand or show its requests, so the `failures` and `vendor-requests` features are skipped there. It embeds about 2,200 short texts.
