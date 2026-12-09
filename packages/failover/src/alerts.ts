// What W1-FAIL tells others, after the change it reports has committed: breaker openings (13.4
// "Vendor signals") and automatic switches that couldn't happen, which page the operator (7.3). The
// composition root wires them: W1-OPS pages, and W1-CRED tells an organization's owners when the
// breaker on its own carrier account opens (QUESTIONS.md Q3). The default only logs.
//
// Switch effects (7.3 "What switching on a fallback does") are the owning packages' work, run after
// every switch commits: reorder a trunk's origination, reorder the outbound routes, queue a re-embed
// (QUESTIONS.md Q14).

import type { Dependency } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { BreakerOpening } from './breakers.ts';

/**
 * What happened when the platform account's breaker on a dependency's active adapter opened (7.3):
 * new work moved (`switched`), or it didn't and the operator is paged: the binding is in manual mode
 * or its dependency is switched only by an operator, no later adapter in its order is Ready with a
 * closed breaker, the capacity check failed, or the switch itself failed (`switch_failed`: the capacity
 * check or the event sink threw, or the binding row is malformed). The breaker stays open in every case.
 */
export interface SwitchDecision {
  dependency: Dependency;
  from: string;
  /** The adapter new work moved to; null when it didn't move. */
  to: string | null;
  outcome: 'switched' | 'manual_mode' | 'no_ready_adapter' | 'no_capacity' | 'switch_failed';
  at: Date;
  /** For `switch_failed`: what went wrong, for the operator's page. */
  error?: string;
}

/** A switch that committed: automatic (`by` is `auto`), an operator's failover or a switch-back. */
export interface SwitchMade {
  dependency: Dependency;
  from: string;
  to: string;
  /** A kit user ID, or `auto`. */
  by: string;
  kind: 'automatic' | 'failover' | 'switch_back';
  at: Date;
}

/**
 * What switching does beyond the binding, per dependency (7.3 "What switching on a fallback does"),
 * called once after each switch commits. The owning packages implement them; the integrator wires them.
 */
export type SwitchEffects = { readonly [K in Dependency]?: (made: SwitchMade) => Promise<void> };

export interface FailoverAlerts {
  /** A breaker opened, on the platform's account or an organization's (7.3). */
  breakerOpened?(opening: BreakerOpening): Promise<void> | void;
  /** The platform breaker on an active adapter opened, and this is what it did to the binding (7.3). */
  switchDecided?(decision: SwitchDecision): Promise<void> | void;
  /** A switch committed but its effect failed: the binding moved, and the operator must finish the job. */
  effectFailed?(made: SwitchMade, error: string): Promise<void> | void;
}

/**
 * Runs the dependency's effect for a committed switch. A failure is logged and paged through
 * `alerts.effectFailed`, and never undoes the switch.
 */
export async function runSwitchEffect(
  effects: SwitchEffects | undefined,
  alerts: FailoverAlerts | undefined,
  logger: Logger | undefined,
  made: SwitchMade,
): Promise<void> {
  const effect = effects?.[made.dependency];
  if (effect === undefined) return;
  try {
    await effect(made);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger?.error('vendor switch effect failed; the binding moved, the effect did not run', {
      dependency: made.dependency,
      from: made.from,
      to: made.to,
      error: message,
    });
    try {
      await alerts?.effectFailed?.(made, message);
    } catch (alertError) {
      logger?.error('failover alert failed', {
        error: alertError instanceof Error ? alertError.message : String(alertError),
      });
    }
  }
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
    else
      logger?.error('vendor breaker opened and new work could not move; paging the operator', {
        ...fields,
        ...(decision.error === undefined ? {} : { error: decision.error }),
      });
  }
  try {
    await alerts?.breakerOpened?.(opening);
    if (decision !== null) await alerts?.switchDecided?.(decision);
  } catch (error) {
    logger?.error('failover alert failed', { error: error instanceof Error ? error.message : String(error) });
  }
}
