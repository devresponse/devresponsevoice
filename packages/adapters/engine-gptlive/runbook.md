# Runbook: packages/adapters/engine-gptlive

GPT-Live is the live voice engine (7.1). When it fails, the carrier passes inbound calls on to the next origination address (Ultravox once Ready, then the safety net), and the dialer moves outbound calls to Out-B (7.1, 9.2). Switching back is manual.

## The API check fails with `auth`

1. An organization's key: W1-CRED marks it invalid and alerts its owners; its calls use the operator's default project meanwhile (7.5). Calls to numbers whose trunk points at the organization's own project keep arriving there: the owner fixes the key.
2. The operator's default: check `OPENAI_API_KEY` in the hosting platform's secret store and in the OpenAI project, rotate it, and redeploy.

## Webhooks don't verify (every incoming call answered with nothing)

`verifyWebhook` returns null for a bad signature, a missing secret, or a signed time more than 5 minutes off.

1. The secret: the project's webhook (dashboard, Settings > Project > Webhooks, event `live.transport.incoming`) must point at `https://<edge>/hooks/openai/<routeToken>`, and its signing secret must be the credential's webhook secret (`OPENAI_WEBHOOK_SECRET` for the default). An organization's credential stays unverified until the owner pastes it (7.5 "Webhooks").
2. The clock: a server clock more than 5 minutes off refuses every webhook. Check NTP on the host.

## `quota`

The project's credit is exhausted or billing is off. On the platform account it counts toward the breaker, which moves new calls to the next engine (7.3); on an organization's own project it opens that account's breaker at once and its calls use the default. Top up in OpenAI's dashboard.

## `rate_limited`

Too many requests or calls at once. Never opens a breaker. Persistent: ask OpenAI for a higher limit.

## The sideband won't attach or keeps dropping

`follow` fails with `timeout` (no handshake in 10 s), or sessions close as `lost`. The call itself carries on at OpenAI (9.3), and with Responses delegation its tools keep working. The runner re-attaches with `follow`. If every attach fails while REST calls work, check outbound WebSocket access from the runner's host to `api.openai.com`.

## Recordings stay `pending` or are `none`

`pending` is retried by the recording job until its give-up bound. `none` on every call means OpenAI kept no recording, which happens when sessions run with `store: false` (QUESTIONS.md Q10): that is a design decision (20.1 row 10), not an outage.

## Calls run past the plan's limit

GPT-Live has no duration setting; the runner hangs up at the limit (QUESTIONS.md Q12). A call longer than the limit means the runner wasn't following it: check the runners and their leases. GPT-Live's own cap is 2 hours.

## Running against OpenAI

See the README, "Running against OpenAI". Use a test project with a spending cap.
