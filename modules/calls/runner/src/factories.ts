// The factories the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `handoff`, the contracts' CallHandoff, which
// call setup and the dialer reach as `domain(services, 'handoff')`, and `calls`, its CallCommands,
// which the tool server reaches as `domain(services, 'calls')`.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { PostgresCallCommands } from './commands.ts';
import { PostgresCallHandoff } from './handoff.ts';

/** The `handoff` service. Stateless: every method runs in the caller's transaction. */
export function createCallHandoff(): PostgresCallHandoff {
  return new PostgresCallHandoff();
}

/**
 * The `calls` service. Stateless; it reads `limits` (W1-LIM) from `services` when a transfer is asked
 * for, so it may be built before that is wired.
 */
export function createCallCommands(services: Services): PostgresCallCommands {
  return new PostgresCallCommands({ limits: () => domain(services, 'limits') });
}
