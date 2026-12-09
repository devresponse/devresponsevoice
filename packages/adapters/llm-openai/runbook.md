# Runbook: packages/adapters/llm-openai

OpenAI is the live model of LLM jobs (7.1), with Anthropic as the automatic fallback. Jobs retry, so a switch loses nothing; switching back is manual.

## `auth`

1. The message names `OPENAI_API_KEY`: the operator's default credential is missing. Set `OPENAI_API_KEY` and `OPENAI_PROJECT_ID` for the edge and the runner (W1-CRED's settings), and redeploy.
2. An organization's key was refused: W1-CRED marks it invalid and tells its owners; its jobs use the default meanwhile (7.5).
3. The operator's key was refused: create a new one in the OpenAI project, save it, redeploy, then revoke the old one.

## `quota`

The account's quota or credit is exhausted, or billing is inactive. On an organization's own account its breaker opens at once and its jobs run on the default (Q6). On the platform account it counts toward the breaker, which moves LLM jobs to Anthropic (7.3). Fix billing in OpenAI's dashboard; switching back is manual.

## `rate_limited`

Too many requests or tokens a minute. It never opens a breaker; jobs retry with backoff. Persistent: raise the project's tier, or lower the LLM jobs' concurrency.

## "llm model refused temperature" in the log

The configured model takes no `temperature` (QUESTIONS.md Q3). Jobs run without it. To make it go away, set `OPENAI_TEXT_REASONING_EFFORT=none` for a reasoning model, or choose another model with `OPENAI_TEXT_MODEL`.

## Changing the model

Set `OPENAI_TEXT_MODEL` for the edge and the runner and redeploy. Run the sandbox suite (README) with the new model first; `check` fails as `not_found` for a model the project can't use.
