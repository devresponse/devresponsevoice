# Runbook: packages/adapters/embed-http

This package is the request code inside the three embedders. It has no settings, no routes and no jobs, and it never runs on its own. An incident with embeddings is the embedder's:

- [embed-openai runbook](../embed-openai/runbook.md), the live embedder.
- [embed-cohere runbook](../embed-cohere/runbook.md) and [embed-voyage runbook](../embed-voyage/runbook.md), the fallbacks.

The same failure on every embedder at once (every answer a `timeout`, or every vector refused) points at this shared code rather than at a vendor: check the latest deploy that changed `packages/adapters/embed-http`, and roll back to the last build that passed on staging (design 9.3).
