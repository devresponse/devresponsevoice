// FakeCallHandoff: handing calls and their webhook events to the runners (9.1 step 5, 4b; QUESTIONS.md
// Q258, Q260) in memory. Call setup's and the dialer's tests write calls with `createCall` (or
// `addCall` for an ID of their own), hand them over through the interface, and read `waiting` and
// `delivered`; `take` stands in for a runner taking a call's lease. Its own run drives it with the
// suite's driver methods, which are its controls.

import type { CallId, OrgId, OrgTransaction } from '../common.ts';
import type { CallHandoff } from '../domains/call-handoff.ts';
import { DomainError } from '../domains/errors.ts';
import type { CallHandoffDriver, WaitingCall } from '../suites/call-handoff.ts';
import type { VoiceEvent } from '../vendors/voice-engine.ts';
import { fakeOrgTransaction } from './org-transaction.ts';

/**
 * Keeps no transactions: a handover is waiting as soon as `handOff` returns, and nothing rolls it
 * back. A call is known when `createCall` or `addCall` wrote it for its organization.
 *
 * Test controls: `createCall`, `addCall`, `waiting`, `take`, `handOffCalls`, `delivered`.
 */
export class FakeCallHandoff implements CallHandoff, CallHandoffDriver {
  readonly #calls = new Set<string>();
  readonly #waiting = new Map<string, WaitingCall>();
  readonly #handOffCalls: WaitingCall[] = [];
  /** Each call's events, in the order kept, by call key. */
  readonly #events = new Map<string, VoiceEvent[]>();
  #next = 1;

  async handOff(tx: OrgTransaction, callId: CallId): Promise<void> {
    this.#handOffCalls.push({ orgId: tx.orgId, callId });
    const key = keyOf(tx.orgId, callId);
    if (!this.#calls.has(key)) {
      throw new DomainError('not_found', 'No such call. Hand over a call written in this transaction.');
    }
    this.#waiting.set(key, { orgId: tx.orgId, callId });
  }

  async deliverEvents(tx: OrgTransaction, callId: CallId, events: readonly VoiceEvent[]): Promise<void> {
    const key = keyOf(tx.orgId, callId);
    if (!this.#calls.has(key)) {
      throw new DomainError('not_found', 'No such call. Deliver events for a call of this organization.');
    }
    const kept = this.#events.get(key) ?? [];
    const seen = new Set(kept.map((event) => event.id));
    for (const event of events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      kept.push(structuredClone(event));
    }
    this.#events.set(key, kept);
  }

  // Test controls (CallHandoffDriver) ---------------------------------------------------------------

  /** Test control: runs `work` with a handle as the organization (TransactionDriver). */
  inTransaction<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
    return work(fakeOrgTransaction(orgId));
  }

  /** Test control: writes a call for the transaction's organization and gives its ID (CallHandoffDriver). */
  createCall(tx: OrgTransaction): CallId {
    const callId = `call_fake_handoff_${this.#next++}`;
    this.addCall(tx.orgId, callId);
    return callId;
  }

  /** Test control: writes a call with an ID of the test's own. */
  addCall(orgId: OrgId, callId: CallId): void {
    this.#calls.add(keyOf(orgId, callId));
  }

  /** Test control: the calls handed over and not yet taken (CallHandoffDriver). */
  waiting(): WaitingCall[] {
    return [...this.#waiting.values()].map((call) => ({ ...call }));
  }

  /** Test control: a runner takes the call, which stops waiting; false when it wasn't waiting. */
  take(orgId: OrgId, callId: CallId): boolean {
    return this.#waiting.delete(keyOf(orgId, callId));
  }

  /** Test control: the events kept for the call, in order, once per ID (CallHandoffDriver). */
  delivered(orgId: OrgId, callId: CallId): VoiceEvent[] {
    return (this.#events.get(keyOf(orgId, callId)) ?? []).map((event) => structuredClone(event));
  }

  /** Test control: every `handOff` call, in order, refused ones included. */
  get handOffCalls(): WaitingCall[] {
    return this.#handOffCalls.map((call) => ({ ...call }));
  }
}

function keyOf(orgId: OrgId, callId: CallId): string {
  return `${orgId}\u0000${callId}`;
}
