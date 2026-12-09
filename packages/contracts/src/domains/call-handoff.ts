// Handing a call to the runners (9.1 step 5, "attach job + NOTIFY"; 9.2; 6.2 "Call runner";
// QUESTIONS.md Q258). Call setup (W1-SETUP) writes the call row on the edge, and the dialer (W2-DIAL)
// does on the runner; a runner then takes the call's lease (`call_state`) and attaches the sideband
// or follows the engine's events. The runners' work queue is W1-RUN's own job, and a package can send
// only its own jobs, so W1-RUN implements this and the others reach it with
// `domain(services, 'handoff')`.

import type { CallId, OrgTransaction } from '../common.ts';

/** Implemented by W1-RUN. */
export interface CallHandoff {
  /**
   * Hands the call to the runners in the caller's transaction, the one that wrote the call row: the
   * runners see it only once that transaction commits, and a rollback takes it back with the row. A
   * runner then takes the call's lease, whichever copy is free first.
   *
   * Handing over a call that is already waiting for a runner does nothing more, so a retried webhook
   * can't attach the call twice. Throws DomainError('not_found') when the transaction's organization
   * has no such call: another organization's call is never handed over.
   */
  handOff(tx: OrgTransaction, callId: CallId): Promise<void>;
}
