// What W1-FAIL tells others, after the change it reports has committed: breaker openings (13.4
// "Vendor signals") and automatic switches that couldn't happen, which page the operator (7.3). The
// composition root wires them: W1-OPS pages, and W1-CRED tells an organization's owners when the
// breaker on its own carrier account opens (QUESTIONS.md Q3). The default only logs.

import type { Dependency } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { BreakerOpening } from './breakers.ts';

/**
 * What happened when the platform account's breaker on a dependency's active adapter opened (7.3):
 * new work moved (`switched`), or it didn't and the operator is paged: the binding is in manual mode
 * or its dependency is switched only by an operator, no later adapter in its order is Ready with a
 * closed breaker, or the capacity check failed.
 */
export interface SwitchDecision {
  dependency: Dependency;
  from: string;
  /** The adapter new work moved to; null when it didn't move. */
  to: string | null;
  outcome: 'switched' | 'manual_mode' | 'no_ready_adapter' | 'no_capacity';
  at: Date;
}

export interface FailoverAlerts {
  /** A breaker opened, on the platform's account or an organization's (7.3). */
  breakerOpened?(opening: BreakerOpening): Promise<void> | void;
  /** The platform breaker on an active adapter opened, and this is what it did to the binding (7.3). */
  switchDecided?(decision: SwitchDecision): Promise<void> | void;
}

/** Calls each alert and logs it; an alert that throws is logged, never passed on to the work. */
export async function sendAlerts(
  alerts: FailoverAlerts | undefined,
  logger: Logger | undefined,
  opening: BreakerOpening,
  decision: SwitchDecision | null,
): Promise<void> {
  const account =
    opening.account.kind === 'default'
      ? { account: 'default' }
      : { account: 'org', org_id: opening.account.orgId, credential_id: opening.account.credentialId };
  logger?.warn('vendor breaker opened', { dependency: opening.dependency, adapter: opening.adapter, ...account });
  if (decision !== null) {
    const fields = { dependency: decision.dependency, from: decision.from, to: decision.to, outcome: decision.outcome };
    if (decision.outcome === 'switched') logger?.warn('vendor switched automatically', fields);
    else logger?.error('vendor breaker opened and new work could not move; paging the operator', fields);
  }
  try {
    await alerts?.breakerOpened?.(opening);
    if (decision !== null) await alerts?.switchDecided?.(decision);
  } catch (error) {
    logger?.error('failover alert failed', { error: error instanceof Error ? error.message : String(error) });
  }
}
