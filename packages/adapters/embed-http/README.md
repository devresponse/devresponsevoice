# packages/adapters/embed-http

`@devresponse/voice-adapter-embed-http` (W1-SUPB; design 7.3, 7.6, 20.2, 20.5): what the three embedding adapters share. [`embed-openai`](../embed-openai/README.md), [`embed-cohere`](../embed-cohere/README.md) and [`embed-voyage`](../embed-voyage/README.md) import it. It is not an adapter of its own: nothing registers it with `adapterFor`.

| Path | What |
| --- | --- |
| `src/http.ts` | JSON requests with a time limit, failures, batches and unit vectors |
| `src/index.ts` | The package's exports |
| `test/http.test.ts` | The shared behaviour, against a fake `fetch` |

## What it exports

- `requestJson(request)`: sends one JSON request with the adapter's `fetch` and a time limit, and returns the parsed body. A failure is a `VendorError` whose kind comes from the status (with `Retry-After`), or from the adapter's `classify` hook when the vendor's body says more. The vendor's error code goes into the message, never its text, which can echo input. No answer within the limit is `timeout`; a network error is `unavailable`.
- `batches(texts, maxCount, maxChars)`: splits texts into requests by each vendor's count and character budget.
- `unitVector(value, adapter)`: checks a vector has `EMBEDDING_DIMENSIONS` numbers and scales it to unit length (Q82).
- `field`, `wordsOf`: read a vendor's answer safely.
- Types: `Fetch`, `JsonRequest`, `ErrorAnswer`, `Classify`.

## Testing

`bun test packages/adapters/embed-http` and `node toolchain/testing/src/run-node.ts packages/adapters/embed-http`. No key or network is needed. Each embedder's own tests cover only what differs: its request, its answer, its errors and its limits.
