# Runbook: packages/adapters/llm-anthropic

Anthropic is the fallback model of LLM jobs (7.1). It takes jobs automatically when OpenAI's breaker opens; switching back is manual.

## The API check fails with `auth`

1. The message names `ANTHROPIC_API_KEY`: set it in the hosting platform's secret store for the edge and the runner, and redeploy. A fallback has no key until it is made Ready (7.4).
2. Otherwise the key was refused: create a new one in the Claude Console, save it, redeploy, then revoke the old one.

## `quota`

The credit balance is spent or billing failed. It counts toward the breaker, which moves LLM jobs to the next Ready adapter (7.3). Buy credits or fix billing in the Console; switching back is manual.

## `rate_limited`

Over the organization's rate limits. It never opens a breaker; jobs retry with backoff. Persistent: raise the usage tier, or lower the LLM jobs' concurrency.

## "llm model refused temperature" in the log

The configured model takes no `temperature` (QUESTIONS.md Q6). Jobs run without it; nothing to do.

## Summaries come back empty

Adaptive thinking used the output budget (QUESTIONS.md Q7). Raise the job's `maxOutputTokens`, or report it for the follow-up that turns thinking off.

## Changing the model

Set `ANTHROPIC_TEXT_MODEL` and redeploy. Run the sandbox suite (README) with the new model first; `check` fails as `not_found` for a model the key can't use.
