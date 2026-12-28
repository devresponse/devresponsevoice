// The factory the composition root wires as `domains.consent` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"). The tool server's recordPreference, the
// verification service, the task service and the dialer read it as `domain(services, 'consent')`.

import type { Services } from '@devresponse/voice-api-kit';
import { depsFromServices } from './deps.ts';
import { env } from './env.ts';
import { type DoNotCallKey, parseDoNotCallKeys } from './keys.ts';
import { PostgresConsentService } from './service.ts';

/**
 * The `consent` service. It holds no state but its keys, so one per process is enough; every method
 * runs in the transaction its caller passes and reads the other services from `services` when it
 * runs (deps.ts), so it may be built before they are wired. `keys` defaults to
 * `DO_NOT_CALL_HMAC_KEYS`.
 */
export function createConsentService(
  services: Services,
  options: { keys?: readonly DoNotCallKey[] } = {},
): PostgresConsentService {
  return new PostgresConsentService({
    deps: depsFromServices(services),
    keys: options.keys ?? parseDoNotCallKeys(env.read().DO_NOT_CALL_HMAC_KEYS),
  });
}
