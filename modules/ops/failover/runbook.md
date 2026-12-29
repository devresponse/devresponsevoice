# Runbook: modules/ops/failover

Breakers, automatic switches and the operator's vendor commands (design 7.3, 13.1). Every process shares the breakers through the Voice database (`ops.failover_breakers`, `ops.vendor_health`), and reads the bindings every 5 seconds (`ops.vendor_bindings`, F5's lookup).

## See where things stand

`GET /v1/ops/vendors` (or `drv ops vendors`): each dependency's active adapter, mode, and per adapter its level, breaker (`closed`, `open`, `half_open`), health and last check. In SQL, as the platform:

```sql
SELECT breaker_key, opened_at, failed_probes_in_a_row, probes_in_flight FROM ops.failover_breakers WHERE opened_at IS NOT NULL;
SELECT adapter, account_kind, ok, failure_kind, probe, at FROM ops.vendor_health
  WHERE dependency = 'email' ORDER BY id DESC LIMIT 50;
```

Never copy `org_id` or `credential_id` values into a ticket or chat beyond what the incident needs.

## A breaker opened and work moved (`vendor.failover`, switched by `auto`)

1. Confirm the vendor's outage (its status page, the `ops.vendor_health` failures and their kinds).
2. New work is on the fallback; work in progress stayed where it was. Watch the fallback's breaker and its capacity.
3. When the primary is healthy, its probes must pass for 15 minutes; then switch back: `POST /v1/ops/vendors/{dependency}/switch-back` with a reason (`drv ops switch-back …`). Nothing switches back on its own.

## A breaker opened and nothing moved (paged: `manual_mode`, `no_ready_adapter`, `no_capacity`, `switch_failed`)

New default-account work on that adapter is refused for 5 minutes at a time (callers see `unavailable` with a retry time; inbound calls go to the safety net, IN-10).

- `manual_mode`: the binding is manual, or the dependency is `carrier.numbers` or `payments`. Decide, then `POST …/failover` with `to` and a reason. `payments` also needs `voice.billing.manage`.
- `no_ready_adapter`: no later adapter is Ready with a closed breaker. `POST …/prepare` makes a Coded one Ready (not `search.index`: backfill and verify it first, 7.6), then fail over.
- `no_capacity`: the fallback can't take the calls at once with 20% headroom. Raise its limit with the vendor, or shed outbound (NF-6), then fail over by hand if it fits.
- `switch_failed`: the capacity check or the switch threw (the page carries the message). The breaker is open and the binding unchanged. Fix the cause, then fail over by hand.

## A switch's follow-up failed (paged: `effectFailed`)

The switch stands. The page names the dependency and the step (the inbound trunk's origination, the outbound route order, re-embedding). Redo that step by hand, or switch again once it is fixed.

## An organization's own account opened

Only that organization is affected; the platform binding never moves. Its work uses the default account meanwhile, except on its own carrier account (Twilio or Telnyx), where its texts and outbound calls wait and its owners are told. One probe after 5 minutes decides; nothing to do unless the owners need help with their account.

## The breakers can't be read

`withFailover` lets work through when the breaker read fails, and logs `failover: reading the breaker failed`. A failed sample write is logged (`failover: recording a vendor sample failed`) and never fails the work. Fix the database first; breakers resume on the next sample.

## Clearing a breaker by hand

Only when a breaker is stuck because of a bug, never to override a real outage: `UPDATE ops.failover_breakers SET opened_at = NULL, probes_in_flight = '{}', failed_probes_in_a_row = 0, counted_after_id = (SELECT coalesce(max(id), 0) FROM ops.vendor_health) WHERE breaker_key = '…';` as the platform (`SET ROLE voice_ops_platform`). Record why in the incident.
