// Handing a call to the runners (9.1 step 5, "attach job + NOTIFY"; 9.2; 6.2 "Call runner";
// QUESTIONS.md Q258). Call setup (W1-SETUP) writes the call row on the edge, and the dialer (W2-DIAL)
// does on the runner; a runner then takes the call's lease (`call_state`) and attaches the sideband
// or follows the engine's events. The runners' work queue is W1-RUN's own job, and a package can send
// only its own jobs, so W1-RUN implements this and the others reach it with
// `domain(services, 'handoff')`. Call events an engine sends by webhook reach the runner the same way
// (9.1 4b; QUESTIONS.md Q260).

import type { CallId, OrgTransaction } from '../common.ts';
import type { VoiceEvent } from '../vendors/voice-engine.ts';

/** Implemented by W1-RUN. */
export interface CallHandoff {
  /**
   * Hands the call to the runners in the caller's transaction: call setup's once the engine has
   * accepted the call, the dialer's once it has placed it. The runners see it only once that
   * transaction commits, and a rollback takes it back. A runner then takes the call's lease, whichever
   * copy is free first.
   *
   * Handing over a call that is already waiting for a runner does nothing more, so a retried webhook
   * can't attach the call twice. Throws DomainError('not_found') when the transaction's organization
   * has no such call: another organization's call is never handed over.
   */
  handOff(tx: OrgTransaction, callId: CallId): Promise<void>;

  /**
   * Hands call events that an engine sent by webhook to the runner that follows the call (9.1 4b;
   * 10.1: Ultravox call events, ElevenLabs post-call; VoiceEngine.parseEvents), in the caller's
   * transaction: the runner sees them only once it commits, and a rollback takes them back. They are
   * kept for the call in the order given, once per event ID within the call: an event whose ID the
   * call already has is dropped, so a retried webhook delivers nothing twice (10.1 "idempotent on the
   * provider's event ID"). The same ID on another call is another event. The runner feeds them to the
   * call's event handler, with what `follow` delivers, de-duplicated by ID across both, whether it
   * holds the call yet or takes it later. Throws DomainError('not_found') when the transaction's
   * organization has no such call, whatever the events: another organization's call never gets them.
   * Called by W1-SETUP. QUESTIONS.md Q260.
   */
  deliverEvents(tx: OrgTransaction, callId: CallId, events: readonly VoiceEvent[]): Promise<void>;
}
