# W1-SUPB: Embeddings and storage adapters

Wave 1. Ready: Wave 0 is merged and Check 0 passed. Card: design section 20.5.

```text
You are building work package W1-SUPB "Embeddings and storage adapters" for DevResponse Voice.
Repository: devresponse/devresponsevoice. Branch: wp/w1-supb-adapters, from main.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W1-SUPB reads" in docs/briefs/W1-SUPB.md; and
design sections 7.1, 7.7 (deletion) and 10.9 (signed uploads) in
docs/design/devresponse-voice-design.md. Read nothing else of the design unless a question forces you to.
You own: packages/adapters/embed-openai/, packages/adapters/embed-cohere/,
packages/adapters/embed-voyage/, packages/adapters/storage-r2/ and packages/adapters/storage-s3/.
Write nowhere else. Need a contract change? Open a contract change request.
Build: Embedder × 3 at 1024 dimensions; BlobStore × 2 with signed GET and PUT, head, copy,
listing, and prefix deletes that report per-key errors.
Done when: embedderContract passes for each embedder and blobStoreContract for each store, on Bun
and Node 24, plus the definition of done in AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains: in CI each adapter talks to
an HTTP-level fake of its vendor in its own test/ folder, never to the vendor.
Record anything the design doesn't answer in the QUESTIONS.md of the adapter it concerns, choose
the most conservative reading, and flag it in the pull request.
```

## The contracts W1-SUPB reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 59,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a suite runs, with its optional features ("Contract suites"; its example is a storage adapter) |
| `src/vendors/embedder.ts` and `src/vendors/blob-store.ts` | The two interfaces, with `BlobTooLargeError` |
| `embedderContract` in `src/suites/embedder.ts` and `blobStoreContract` in `src/suites/blob-store.ts`, with `src/suites/instance.ts` | The suites each adapter passes, their drivers, and the features a run may skip (`EmbedderFeature`, `BlobStoreFeature`) |
| `src/fakes/embedder.ts`, `src/fakes/blob-store.ts`, and how `test/supporting.test.ts` runs the suites against them | What passing looks like, and drivers to copy from |
| `src/vendors/errors.ts` | `VendorError` and the failure kinds `check()` and every call must report (Q80) |
| `CredentialBinding` and `AdapterOf` in `src/vendors/dependency.ts`; `CredentialResolver`, `Secret` and the default credential IDs in `src/vendors/credentials.ts`; `FakeCredentialResolver` in `src/fakes/credentials.ts` | How the OpenAI embedder is bound to an organization's own key, an exact credential, or the operator's default (Q4, Q17) |
| `EMBEDDING_DIMENSIONS` and `UPLOAD_LIMITS` in `src/constants.ts` | 1024 dimensions, and the signed URLs' lifetimes. Use the constants, never the numbers |
| `QUESTIONS.md` entries Q4, Q6, Q10, Q13, Q14, Q17, Q79 to Q84, Q87 to Q89 and Q194 | The readings the suites test: content types and `inputType` (Q10, Q84), checks (Q13, Q80), verified deletion (Q14, Q87), whose key embeds (Q17), skipped features (Q79), sandbox runs (Q81), unit-length vectors (Q82), batches of any size (Q83), `copy` (Q88), signed URL lifetimes (Q89), and `quota` never reported as `rate_limited` (Q6, Q194) |

## Notes for this repository as it is today

- **The folders don't exist yet.** Each adapter is its own package, named in `workspace-layout.json` (`@devresponse/voice-adapter-embed-openai` and so on), of kind `adapter`: it may import the contracts, `packages/core` and the test API, and is the only kind of package that may import a vendor SDK (`vendorSdks` there). Any library you choose has an exact version at least 24 hours old and runs on Bun and Node 24 without `Bun.*` (AGENTS.md, "Dependencies").
- **IDs.** The stores' IDs are `r2` and `s3` (`BlobStore.id`). Name the embedders `openai`, `cohere` and `voyage`, the vendor part of each folder's name, with fingerprints such as `openai:text-embedding-3-small:1024`. An adapter's `id` is the ID it is registered under (`AdapterFactory` in `packages/jobs/src/lookup.ts`), and the first rows of `vendor_bindings` use these IDs (`docs/briefs/QUESTIONS.md` Q8).
- **Wiring.** Each package exports a factory that takes its settings and gives the adapter. The integrator registers the factories in `apps/server` (packages/jobs README, "The adapter lookup") after your merge. Your pull request shows the call.
- **Whose key.** The OpenAI embedder reads no key from the environment: it is given a `CredentialResolver` and uses `credentialFor(orgId, 'openai')` at each request when bound to `{ orgId }`, exactly the credential when bound to `{ credential }`, and `byId('env:openai')` when unbound (Q17). W1-CRED builds the resolver; use `FakeCredentialResolver` in tests. Cohere and Voyage have `vendor: null`, hold no organization credential, and ignore any binding.
- **Settings.** Cohere's and Voyage's keys and each store's endpoint, bucket and keys are declared in the adapter's own `src/env.ts` (AGENTS.md rule 4), for the roles that use them: the edge and the runner, never the parser, which holds no storage keys (7.7). `bun run smoke` starts every role with none of your settings, and a fallback has no keys until it is made Ready. So a missing setting must not stop a role from starting: the adapter's `check()` fails with `auth`, naming the setting. Record this reading.
- **Vectors.** Each embedder sends 1024 as the vendor's output dimension, returns unit-length vectors (normalize when the model doesn't, Q82), splits large batches itself (the suite sends 2,100 texts, Q83), and maps `inputType` to the vendor's document and query types where it has them (Q84). Check each vendor's current limits and parameters in its API reference.
- **Storage.** R2 and S3 both speak the S3 API. `copy` replaces the content type and stores the copy as an attachment (Q88). A signed PUT fixes the declared content type (10.9). A prefix delete reads the per-key errors inside a 200 answer, which both R2 and S3 can return, and reports those keys in `failedKeys` (7.7, deletion step 4; Q14). `list` follows continuation tokens across pages. `deletePrefix('')` is refused (Q87).
- **Tests.** No vendor key may be in GitHub (AGENTS.md, "Where keys live"), and CI runs only Postgres. So each adapter's suite runs in CI against an HTTP-level fake of its vendor in the adapter's `test/` folder, built from the vendor's API reference: take the vendor's base URL or `fetch` as an option so a test can answer for it. Skip only a feature that fake truly can't give, and say in the pull request which features ran. The fake embedder's vectors (`FakeEmbedder`) may serve as your fake's answers, since tests may import the contracts' fakes. Checking signed URLs needs a server that verifies AWS signatures: if your fake can't, run the storage suites against an S3-compatible server in a container, and ask the integrator, by change request, to add one to CI (`.github/workflows/` is F1's).
- **Live runs.** Running each suite against a real sandbox (README "Contract suites"; Q81) waits for the protected GitHub environment that only Yuri creates. Until then, each adapter's README gives the command that runs its suite against a sandbox with keys from the shell, for the operator.
