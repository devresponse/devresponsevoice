# packages/credentials

`@devresponse/voice-credentials` (W1-CRED; design 7.5, 12): organization credentials. Each organization may keep its own OpenAI and Twilio keys (Ultravox, ElevenLabs and Telnyx once coded); every request to those vendors uses the credential resolved for that organization at that moment, and the operator's default otherwise.

| File | What |
| --- | --- |
| `src/service.ts` | `OrgCredentials`: the contracts' `CredentialResolver` (`credentialFor`, `byRouteToken`, `byId`, `reportFailure`), and `save`, `recheck`, `remove`, `list`, `listOps` behind the routes |
| `src/envelope.ts` | Envelope encryption: AES-256-GCM with a data key per row, wrapped by the `KeyWrapper` with the row as its context |
| `src/local-wrapper.ts` | `LocalKeyWrapper`: a key from `CREDENTIALS_LOCAL_KEY`, for development and tests only; refuses `NODE_ENV=production` |
| `src/defaults.ts` | The operator's defaults from the environment: `env:<vendor>`, version 1, route token `env_<vendor>` |
| `src/validation.ts` | Checks a credential through the `check(credential)` of the coded adapter whose `vendor` matches, found through the adapter lookup |
| `src/alerts.ts` | The operator's log line, and the owners' emails (`PeopleDirectory.list(orgId, 'owners')`, the `email` dependency) |
| `src/changes.ts` | `listenForChanges`: `LISTEN credentials_changed` in the background, clearing the cache |
| `src/routes.ts` | `/v1/credentials` and `/v1/ops/credentials` |
| `src/jobs.ts` | `credentials.recheck_all` (daily), `credentials.recheck`, `credentials.notify_owners` |
| `src/env.ts` | The seven default variables of 7.5, the fallback vendors' optional ones, and the wrapper choice |
| `migrations/` | The `credentials` table: one row per version, forced row-level security |

## Rules it keeps

- **Resolution** (7.5): the organization's current version when it is `valid` and the breaker on its own account is closed, else the default. For a phone carrier (`CARRIER_VENDORS`) an organization with its own account never gets the default: `credentialFor` throws `OwnCarrierUnavailableError` and its texts and outbound calls wait (contracts Q202).
- **Versions** (contracts Q5, Q73): a save adds a version with the same ID and route token. A call keeps its version through `byId(id, version)`, even after a newer save or a refusal. `DELETE` removes every version: nothing finds it any more.
- **Cache** (7.5): which version is current, per organization and vendor, for 30 seconds (`ORG_CREDENTIALS.CACHE_TTL_MS`). Each change sends `NOTIFY credentials_changed` with the organization's ID; the listener clears that organization in every process. Unwrapped data keys stay in memory per row, so KMS is not on the call path.
- **Validation** (7.5): on save, daily, at once after a failure, on `…/verify` and on `…/recheck`. `auth` from the vendor makes the key `invalid` (and raises `credential.invalid` and an alert, except on its first save); no answer leaves the status as it is. An OpenAI key without its webhook secret stays `unverified`.
- **Access** (7.5, 12): routes need `voice.credentials.manage` and are refused under `DR-Act-As`; the API shows the clear fields and the last 4 characters of the secret, never more; every save and removal emails the owners.

## Wiring (apps/server)

```ts
import { kmsKeyWrapperFromEnv } from '@devresponse/voice-adapter-kms-aws';
import {
  configureCredentials, credentialsEnv, defaultCredentialsFromEnv, listenForChanges,
  localKeyWrapperFromEnv, OrgCredentials, queueOwnerNoticeWith,
} from '@devresponse/voice-credentials';

const values = credentialsEnv.read();
const wrapper = values.CREDENTIALS_KEY_WRAPPER === 'kms' ? kmsKeyWrapperFromEnv() : localKeyWrapperFromEnv(values);
const service = new OrgCredentials({
  db, wrapper, lookup, logger,
  defaults: defaultCredentialsFromEnv(values),
  breakers,                                   // W1-FAIL's BreakerState
  events,                                     // W1-EVT's EventSink<OrgTransaction>
  queueOwnerNotice: queueOwnerNoticeWith(jobs.send),
});
configureCredentials({ service, db, people, lookup, logger });
const listener = listenForChanges({ connect: () => openListenConnection(DATABASE_URL), onChange: (org) => service.invalidate(org), logger });
```

`openListenConnection` opens one `pg.Client` outside the pool (never through a transaction-mode pooler) and adapts it to `NotificationConnection`. The same `wrapper` is the `KeyWrapper` other packages use for their secrets (W1-EVT's webhook signing secrets). QUESTIONS.md Q7 and Q15 explain why the wiring is the composition root's.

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

`bun test packages/credentials` and `node toolchain/testing/src/run-node.ts packages/credentials`, with `DATABASE_URL` pointing at Postgres 18 (packages/db README, "Testing"). The resolver passes `credentialResolverContract` and the local wrapper `keyWrapperContract` (without `failures`: a key in memory has no service to fail). Vendors, events, people and email are the contracts' fakes; no real key is used anywhere.
