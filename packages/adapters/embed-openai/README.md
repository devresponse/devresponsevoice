# packages/adapters/embed-openai

`@devresponse/voice-adapter-embed-openai` (W1-SUPB; design 7.1, 7.6): OpenAI `text-embedding-3-small` at 1024 dimensions, the live embedder (7.1), as the contracts' `Embedder`, registered under the ID `openai` with the fingerprint `openai:text-embedding-3-small:1024`. Its `vendor` is `openai`: it runs on the organization's own key when bound to it (7.5; contracts Q17).

| Path | What |
| --- | --- |
| `src/index.ts` | The embedder and `openAiEmbedderFactory` |
| `test/fake-openai.ts` | An HTTP-level fake of the vendor's API, built from its API reference |
| `test/openai.test.ts` | `embedderContract` against the fake with every feature, plus the adapter's own tests |
| `test/sandbox.ts` | The suite against the real API, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

Requests, failures, batches and unit vectors go through [`packages/adapters/embed-http`](../embed-http/README.md), which the three embedders share (QUESTIONS.md Q1).


- Sends 1024 as the output dimension, and scales every vector to unit length (contracts Q82).
- Splits any number of texts into requests of at most 2,048 texts and 300,000 tokens, one after another, and returns the vectors in the order of the texts (Q83; QUESTIONS.md Q5).
- The model embeds documents and queries alike, so `inputType` is ignored (Q10).
- Refuses an overlong text rather than embed its start alone (QUESTIONS.md Q8).
- `check` is `GET /v1/models/text-embedding-3-small`: it embeds nothing (13.4).
- Failures are `VendorError`s: an exhausted quota or unpaid account is `quota` whatever the status, a plain 429 `rate_limited`, 401 and 403 `auth`, 5xx and network errors `unavailable`, no answer within 30 seconds `timeout` (Q6, Q194; QUESTIONS.md Q3, Q4).

## Whose key

It reads no key from the environment. It is given W1-CRED's `CredentialResolver` and the binding the adapter lookup asks for (`CredentialBinding`; contracts Q4, Q17):

- `{ orgId }`: `credentialFor(orgId, 'openai')` at every request, so a key the organization saves applies from the next request, and an organization without a valid key (or with its account's breaker open) gets the operator's default.
- `{ credential }`: exactly that credential, whatever its status. A credential of another vendor is refused as `invalid_request` before any request.
- none: the operator's default, `byId('env:openai')`.

Every request carries the bound credential, `check` included. Failures are thrown as `VendorError`s; recording them on the credential's account and reporting refused keys is W1-FAIL's and W1-CRED's (QUESTIONS.md Q9).

## Wiring

The integrator registers the factory in `apps/server` (packages/jobs README, "The adapter lookup"):

```ts
import { openAiEmbedderFactory } from '@devresponse/voice-adapter-embed-openai';

const adapters = { embeddings: { openai: openAiEmbedderFactory({ credentials }) } /* , … */ }; // credentials: W1-CRED's resolver
```

## Testing

`bun test packages/adapters/embed-openai` and `node toolchain/testing/src/run-node.ts packages/adapters/embed-openai`. No key or network is needed: the embedder sends every request to `test/fake-openai.ts` through its `fetch` option; the contracts' `FakeCredentialResolver` stands in for W1-CRED's, and the fake logs which credential each request's key belongs to. Every feature of the suite runs; none is skipped.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against the real API from a shell that holds a test key:

```sh
OPENAI_API_KEY=... bun test ./packages/adapters/embed-openai/test/sandbox.ts
```

A live account can't fail on demand or show its requests, so the `failures` and `vendor-requests` features are skipped there. It embeds about 2,200 short texts.
