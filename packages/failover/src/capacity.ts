// The capacity check before an automatic switch (7.3): new work moves to the fallback "only if the
// current number of calls at once fits within the fallback's known limit with 20% headroom" (13.2
// lists the limits). This package knows neither number, so the composition root passes them in.

import { type Dependency, VENDOR_SWITCHING } from '@devresponse/voice-contracts';
import type { PlatformTransaction } from '@devresponse/voice-db';

/** What the check is asked: new work on `dependency` would move from `from` to `to`. */
export interface CapacityQuestion {
  dependency: Dependency;
  from: string;
  to: string;
  /**
   * The transaction the switch runs in, which holds the breaker's and the binding's locks. Read the
   * database through it, never through another connection: a second connection waited for while the
   * locks are held can exhaust the pool when many failures arrive at once.
   */
  tx: PlatformTransaction;
}

/** Whether the fallback can take the work now (7.3). False keeps the work where it is and pages the operator. */
export type CapacityCheck = (question: CapacityQuestion) => Promise<boolean>;

export interface HeadroomCapacityOptions {
  /** The calls at once on the dependency now (13.2): the work that would move. Read through `tx`. */
  callsAtOnce: (dependency: Dependency, tx: PlatformTransaction) => Promise<number>;
  /**
   * The fallback's known limit of calls at once on this dependency (13.2, such as an engine's tier),
   * or null when it has none that matters (email, LLM jobs, storage).
   */
  limitOf: (dependency: Dependency, adapter: string) => number | null;
}

/**
 * The 7.3 rule: the calls at once fit when they are at most the fallback's limit less
 * VENDOR_SWITCHING.AUTO_SWITCH_HEADROOM_RATIO of it. A fallback with no known limit always fits; one
 * whose limit is zero never does.
 */
export function headroomCapacityCheck(options: HeadroomCapacityOptions): CapacityCheck {
  return async ({ dependency, to, tx }) => {
    const limit = options.limitOf(dependency, to);
    if (limit === null) return true;
    if (!(limit > 0)) return false;
    const calls = await options.callsAtOnce(dependency, tx);
    return calls <= limit * (1 - VENDOR_SWITCHING.AUTO_SWITCH_HEADROOM_RATIO);
  };
}
