# modules/ops/failover

`@devresponse/voice-failover` (W1-FAIL, design 7.2, 7.3, 7.4, 13.1): `withFailover`, the breakers per adapter and account, the automatic switch with its capacity check, and `/v1/ops/vendors`. It implements the contracts' `Failover`, `HealthRecorder` and `BreakerState`, and passes `failoverContract` on Bun and Node 24.

| Path | What |
| --- | --- |
| `src/failover.ts` | `VendorFailover` (`createFailover`, `createFailoverServices`): `withFailover`, `record`, `orgAccountOpen`, `orgAccountClosed` (a read that takes no probe place, contracts Q272), and the automatic switch |
| `src/breakers.ts` | The breakers over `ops.vendor_health` and `ops.failover_breakers`: the 7.3 rule, the probe after `OPEN_MS`, the gate |
| `src/bindings.ts` | `ops.vendor_bindings` rows as `Binding`, and `switchBinding`, which moves new work and emits its event in one transaction |
| `src/capacity.ts` | `CapacityCheck` and `headroomCapacityCheck`: the calls at once must fit the fallback's limit with 20% headroom |
| `src/alerts.ts` | `FailoverAlerts`: breaker openings and switch decisions, after they commit |
| `src/vendors.ts` | `VendorOps`: list, failover, switch-back and prepare, as `/v1/ops/vendors` does them |
| `src/routes.ts` | The four catalog routes, over `services(c)` |
| `src/tables.ts` | The ops tables' types and `scoped`, which runs each query as the ops module (`inModule`); the tables are in db/migrations/20261229000900_ops_baseline.sql |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Wiring it (the composition root)

W1-FAIL implements two `DomainServices` keys, `failover` (contracts `Failover`) and `health` (`HealthRecorder`), as one object that also answers W1-CRED's `BreakerState`. `apps/server` builds it once per process with `createFailoverServices`:

```ts
let breakers: BreakerState;
const credentials = createCredentialResolver({
  breakers: { orgAccountOpen: (id) => breakers.orgAccountOpen(id), orgAccountClosed: (id) => breakers.orgAccountClosed(id) },
}); // W1-CRED
const fail = createFailoverServices({
  db,                                 // services.db
  lookup: adapters,                   // services.adapters: F5's createAdapterLookup
  credentials,                        // or () => credentials, when built after
  events: platformEvents,             // W1-EVT's EventSink<PlatformTransaction>
  capacity: headroomCapacityCheck({ callsAtOnce, limitOf }), // 7.3, 13.2 (QUESTIONS.md Q2)
  alerts: { breakerOpened, switchDecided, effectFailed }, // W1-OPS pages; organization openings go to W1-CRED (Q3)
  effects: { 'voice.inbound': ensureOrigination, 'voice.outbound': reorderRoutes, embeddings: reembed }, // after each switch commits (Q14)
  credentialFailures: credentials,    // optional: reports auth and quota on an organization's own key (Q4)
  logger,
  now,
});
breakers = fail.breakers;
const domains = { ...others, credentials, platformEvents, failover: fail.failover, health: fail.health };
```

Domain code calls `domain(services, 'failover').withFailover(dependency, fn, { orgId })` for new work. Work pinned to an adapter (call setup's answer, a dialled leg, W1-OPS's probes) records its own outcome with `domain(services, 'health').record(sample)`. W1-CRED's `credentialFor` reads `breakers.orgAccountOpen(credentialId)`, or `breakers.orgAccountClosed(credentialId)` for a caller that records no outcome (`{ probe: false }`, contracts Q272), which takes no probe place.

The routes in `src/routes.ts` need no wiring of their own: each handler builds its `VendorOps` from `services(c)` (the database, `adapters`, `now`, `logger`), and reads `domain(…, 'credentials')` and `domain(…, 'platformEvents')` only when `prepare` or a switch needs them; until those are wired, that request answers a logged 500 (`ServiceNotWiredError`).

## How the breakers work

Every sample is an `ops.vendor_health` row. Each breaker has an `ops.failover_breakers` row: one per dependency and adapter on the platform's default account, one per credential on an organization account. Recording a sample locks that row, inserts the sample, applies the rule and, when the platform account's breaker on the active adapter opens, runs the automatic switch in a savepoint of the same transaction, so the binding, its audit columns, the public `vendor.failover` event and the internal `ops.vendor.switched.v1` (with its `direction`, `failover` or `switch_back`) commit together, and a capacity check or switch that throws leaves the breaker open and pages `switch_failed` (Q15). Every process reads the same rows, so a breaker opened by the runner's probes refuses the edge's work at once, and a switch reaches every lookup within F5's 5-second cache.

- **Opens** at 50% vendor-side failures over at least 10 attempts younger than 60 s (`BREAKER_RULE`); on the platform account also at 3 failed probes in a row; on an organization account at its first `quota` failure (contracts Q6, open for Yuri, built to the reading). 429s, refused credentials and our own mistakes never count.
- **Open** for 5 minutes: new default-account work that can't move is refused with a `VendorError` `unavailable` and `retryAfterMs`, without calling the vendor.
- **Then** one call goes through; the first sample after that decides: a vendor-side failure opens it again, anything else closes it.
- **Switch** only from the active adapter, in `auto` mode, never on `carrier.numbers` or `payments`, on `search.index` only back to Postgres, to the first later Ready adapter whose own breaker is closed, and only if the capacity check passes (it gets the transaction, `tx`, so it needs no second connection). Otherwise `switchDecided` pages the operator. After any switch commits, the dependency's `effects` function runs; a failure is paged through `effectFailed` and the switch stays (Q14). Switching back is always an operator's.
- An organization's failing account opens only its own breaker: its work uses the default account meanwhile, except on its own carrier account, where `credentialFor` throws `OwnCarrierUnavailableError` and the work waits. It never moves a binding.

## /v1/ops/vendors

| Route | Does |
| --- | --- |
| `GET /v1/ops/vendors` | Every binding row with each adapter's level, platform breaker, health (breaker closed and latest sample passed) and last check. A dependency with no row isn't listed. |
| `POST …/{dependency}/failover` | Moves new work to `to`, or the next Ready adapter; never to the primary (use switch-back). Failing over `carrier` moves `carrier.numbers` too when it is on the same carrier. Emits `vendor.failover` for each. |
| `POST …/{dependency}/switch-back` | Moves new work back to the first adapter once its breaker is closed and its probes have passed for 15 minutes. Moves `carrier.numbers` back with `carrier`. Emits `vendor.switched_back` for each. |
| `POST …/{dependency}/prepare` | Runs the adapter's `prepare` and then its `check` with the operator's default credential, then marks a Coded adapter Ready. A failed check answers 409 and leaves it Coded. Refuses `search.index`. |

Switching `payments` also needs `voice.billing.manage`. A dependency with no binding row answers 404; a target that isn't Ready, the active adapter or a switch-back too early answers 409.

## Testing

`bun test modules/ops/failover` and `node toolchain/testing/src/run-node.ts modules/ops/failover`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). `test/contract.test.ts` runs `failoverContract` with F5's real lookup over `ops.vendor_bindings`; `test/rules.test.ts` covers events, alerts, shared breakers and organization accounts; `test/routes.test.ts` the routes through the API kit. Vendors, credentials and events are the contracts' fakes.
