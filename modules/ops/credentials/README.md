# modules/ops/credentials

`@devresponse/voice-credentials` (W1-CRED; design 7.5, 12): organization credentials. Each organization may keep its own OpenAI and Twilio keys (Ultravox, ElevenLabs and Telnyx once coded); every request to those vendors uses the credential resolved for that organization at that moment, and the operator's default otherwise.

| File | What |
| --- | --- |
| `src/service.ts` | `OrgCredentials`: the contracts' `CredentialResolver` (`credentialFor`, `byRouteToken`, `byId`, `reportFailure`), and `save`, `recheck`, `remove`, `list`, `listOps` behind the routes |
| `src/envelope.ts` | Envelope encryption: AES-256-GCM with a data key per row, wrapped by the `KeyWrapper` with the row as its context |
| `src/local-wrapper.ts` | `LocalKeyWrapper`: a key from `CREDENTIALS_LOCAL_KEY`, for development and tests only; refuses `NODE_ENV=production` |
| `src/defaults.ts` | The operator's defaults from the environment: `env:<vendor>`, version 1, route token `env_<vendor>` |
| `src/validation.ts` | Checks a credential through the `check(credential)` of the coded adapter whose `vendor` matches, found through the adapter lookup |
| `src/alerts.ts` | The operator's log line, and the owners' emails (`PeopleDirectory.list(orgId, 'owners')`, the `email` dependency) |
| `src/changes.ts` | `watchCredentialChanges`: `LISTEN credentials_changed` through `Services.notifications`, clearing the cache |
| `src/termination.ts` | `TerminationStore`: the contracts' `TerminationSecrets`, trunk termination passwords, encrypted, one rotation per trunk at a time (QUESTIONS.md Q16, Q19) |
| `src/routes.ts` | `/v1/credentials` and `/v1/ops/credentials` |
| `src/jobs.ts` | `credentials.recheck_all` (daily), `credentials.recheck`, `credentials.notify_owners`, `credentials.rotate_termination_all` (daily) and `credentials.rotate_termination` |
| `src/rotation.ts` | `rotateTermination`: one trunk's monthly termination password rotation (QUESTIONS.md Q20) |
| `src/env.ts` | The seven default variables of 7.5, the fallback vendors' optional ones, and the wrapper choice |
| `src/tables.ts` | `ops.credentials` (one row per version, forced row-level security) and `ops.termination_credentials` (db/migrations/20261229000900_ops_baseline.sql), and `scoped`, which runs each query as the ops module (`inModule`). Every save, status change and removal also publishes `ops.credential.updated.v1` (no secret) in its transaction |

## Rules it keeps

- **Resolution** (7.5): the organization's current version when it is `valid` and the breaker on its own account is closed, else the default. With `{ probe: false }` the breaker is read with `orgAccountClosed`, which takes no probe place, so a half-open account counts as open: for a caller that records no outcome, such as W1-API's trunk keeper (contracts Q272). For a phone carrier (`CARRIER_VENDORS`) an organization with its own account never gets the default: `credentialFor` throws `OwnCarrierUnavailableError` and its texts and outbound calls wait (contracts Q202).
- **Versions** (contracts Q5, Q73): a save adds a version with the same ID and route token. A call keeps its version through `byId(id, version)`, even after a newer save or a refusal. `DELETE` removes every version: nothing finds it any more.
- **Cache** (7.5): which version is current, per organization and vendor, for 30 seconds (`ORG_CREDENTIALS.CACHE_TTL_MS`). Each change sends `NOTIFY credentials_changed` with the organization's ID; the listener clears that organization in every process. Unwrapped data keys stay in memory per row, so KMS is not on the call path.
- **Validation** (7.5): on save, daily, at once after a failure, on `…/verify` and on `…/recheck`. `auth` from the vendor makes the key `invalid` (and raises `credential.invalid` and an alert, except on its first save); no answer leaves the status as it is and queues a re-check, which the job retries until the vendor answers. An OpenAI key without its webhook secret stays `unverified`.
- **Access** (7.5, 12): routes need `voice.credentials.manage` and are refused under `DR-Act-As`; the API shows the clear fields and the last 4 characters of the secret, never more; every save and removal emails the owners.

## Wiring (apps/server)

This package implements two `Services` keys (AGENTS.md "Services"): `keys` and `credentials`. Its routes and jobs read them with `services(c)` and `jobServices(job)`, and the owners' email job reads `people` (W1-API) and sends through `failover` (W1-FAIL: `withFailover('email', ...)`, so each send records a health sample, 7.3). Wire `keys` first, since `credentials` and other packages' stored secrets (W1-EVT's webhook signing secrets) use it.

```ts
import { kmsKeyWrapperFromEnv } from '@devresponse/voice-adapter-kms-aws';
import {
  createKeyWrapper, createOrgCredentials, credentialsEnv, watchCredentialChanges,
} from '@devresponse/voice-credentials';

const values = credentialsEnv.read();
const keys = createKeyWrapper(values, () => kmsKeyWrapperFromEnv()); // local wrapper when CREDENTIALS_KEY_WRAPPER=local (never in production)
const credentials = createOrgCredentials({
  db, keys, values,
  breakers,                       // W1-FAIL's BreakerState
  adapters,                       // Services.adapters
  events: domains.events,         // W1-EVT's EventSink<OrgTransaction>
  send: jobs.send,                // the owners' emails and the re-check after a failure
  logger, now,
});
domains.keys = keys;
domains.credentials = credentials;
const stop = await watchCredentialChanges(notifications, (org) => credentials.invalidate(org)); // Services.notifications
domains.terminationSecrets = createTerminationSecrets({ db, keys, now }); // TerminationSecrets, for prepare and the dialer (Q19)
failoverAlerts.breakerOpened = ({ credentialId, reason }) => credentials.carrierWaiting(credentialId, reason); // W1-FAIL (Q12)
// W1-OPS's 13.4 API checks: checkKeyWrapper(keys) wraps and unwraps a test key.
```

Build one `credentials` per process: it holds the caches. `watchCredentialChanges` clears an organization's entries on each `NOTIFY credentials_changed` and everything on a reconnect. The routes answer 500 while `credentials` isn't wired, or is wired to something other than `createOrgCredentials`'s service (QUESTIONS.md Q7).

## Placeholder values for `bun run smoke`

`apps/server/check-env.json` needs these (made up, never real keys), with `KMS_KEY_ID` from the KMS adapter:

```json
{
  "KMS_KEY_ID": "arn:aws:kms:ca-central-1:000000000000:alias/voice-credentials-check",
  "OPENAI_API_KEY": "placeholder-openai-api-key-not-real",
  "OPENAI_PROJECT_ID": "proj_placeholder",
  "OPENAI_WEBHOOK_SECRET": "whsec_placeholdernotreal0000",
  "TWILIO_ACCOUNT_SID": "AC00000000000000000000000000000000",
  "TWILIO_API_KEY_SID": "SK00000000000000000000000000000000",
  "TWILIO_API_KEY_SECRET": "placeholder-not-real-0000",
  "TWILIO_AUTH_TOKEN": "placeholder-not-real-0000"
}
```

## Testing

`bun test modules/ops/credentials` and `node toolchain/testing/src/run-node.ts modules/ops/credentials`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). The resolver passes `credentialResolverContract` and the local wrapper `keyWrapperContract` (without `failures`: a key in memory has no service to fail). Vendors, events, people and email are the contracts' fakes; no real key is used anywhere.
