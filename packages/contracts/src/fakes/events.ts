// An in-memory EventSink (20.6) for the tests of every package that emits events. It checks each
// event against the catalog as W1-EVT's `emit` does, and records it as the envelope the stream and
// webhooks would carry (10.5, 10.9). Deterministic: IDs come from a counter, like the `events`
// bigserial (8), and timestamps from the clock it is given, which stands still at
// 2026-01-01T00:00:00Z when none is.

import type { EventId, OrgId, OrgTransaction } from '../common.ts';
import {
  type EmittableEventType,
  EVENT_CATALOG,
  type EventEnvelope,
  type EventInput,
  type EventSink,
  type EventType,
  isEventType,
  parseEventData,
} from '../events.ts';

/**
 * Stands in for the transaction W1-EVT emits operator events in, outside any organization (20.6).
 * W1-EVT chooses the real type; a fake sink takes any type that has no `orgId`.
 */
export interface FakeOperatorTransaction {
  readonly scope: 'operator';
}

/** A fresh operator transaction handle: each one is a separate transaction for `FakeEventSink.rollback`. */
export function fakeOperatorTransaction(): FakeOperatorTransaction {
  return { scope: 'operator' };
}

export interface FakeEventSinkOptions {
  /**
   * Stamps each event (8 `events.at`). Default: stopped at 2026-01-01T00:00:00Z, so that runs are
   * deterministic (README "Fakes"); a test that tells events apart by time gives a clock it can move.
   */
  now?: () => Date;
}

/** The default clock's time: it never moves. */
const FAKE_EVENTS_EPOCH_MS = Date.UTC(2026, 0, 1);

/**
 * Checks and records every event emitted through it, in emit order, with IDs `"1"`, `"2"`… An
 * organization's event takes the organization from its transaction (`tx.orgId`, as made by
 * `fakeOrgTransaction`); an operator event must come from a transaction without one, such as
 * `fakeOperatorTransaction()`, and has `org_id: null`. Data that doesn't match the catalog rejects
 * with the catalog's ZodError, and a misplaced event with a TypeError; neither is recorded.
 *
 * `OpTx` is the operator transaction type of the code under test (default `FakeOperatorTransaction`).
 *
 * Test controls: `emitted`, `ofType`, `forOrg`, `last`, `rollback`, `failNext`, `clear`.
 */
export class FakeEventSink<OpTx = FakeOperatorTransaction> implements EventSink<OrgTransaction>, EventSink<OpTx> {
  readonly #now: () => Date;
  #nextId = 1;
  #recorded: Array<{ envelope: EventEnvelope; tx: unknown }> = [];
  readonly #failures: Error[] = [];

  constructor(options: FakeEventSinkOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_EVENTS_EPOCH_MS));
  }

  async emit<Tx extends OrgTransaction | OpTx>(tx: Tx, event: EventInput<EmittableEventType<Tx>>): Promise<EventId> {
    const failure = this.#failures.shift();
    if (failure !== undefined) throw failure;
    const { type, data } = readInput(event);
    const parsed = parseEventData(type, data);
    const orgId = orgIdOf(tx);
    if (EVENT_CATALOG[type].audience === 'org') {
      if (orgId === null) {
        throw new TypeError(`${type} belongs to an organization: emit it in the organization's transaction (20.6)`);
      }
    } else if (orgId !== null) {
      throw new TypeError(`${type} is an operator event: emit it outside any organization's transaction (20.6)`);
    }
    const id = String(this.#nextId);
    this.#nextId += 1;
    const envelope = { id, type, timestamp: this.#now().toISOString(), org_id: orgId, data: parsed } as EventEnvelope;
    this.#recorded.push({ envelope, tx });
    return id;
  }

  /** Test control: every event emitted and not rolled back, oldest first, as envelopes. Copies. */
  get emitted(): EventEnvelope[] {
    return this.#recorded.map((recorded) => structuredClone(recorded.envelope));
  }

  /** Test control: the events of one type, oldest first. */
  ofType<T extends EventType>(type: T): Array<EventEnvelope<T>> {
    return this.emitted.filter((envelope) => envelope.type === type) as unknown as Array<EventEnvelope<T>>;
  }

  /** Test control: one organization's events, oldest first. */
  forOrg(orgId: OrgId): EventEnvelope[] {
    return this.emitted.filter((envelope) => envelope.org_id === orgId);
  }

  /** Test control: the newest event, or undefined when none was emitted. */
  get last(): EventEnvelope | undefined {
    const recorded = this.#recorded.at(-1);
    return recorded === undefined ? undefined : structuredClone(recorded.envelope);
  }

  /**
   * Test control: drops the events emitted in `tx`, as rolling back that transaction would: an event
   * is written in the same transaction as the change (10.9 "Source"). Their IDs are never reused, as
   * a sequence doesn't roll back. Returns how many events were dropped.
   */
  rollback(tx: OrgTransaction | OpTx): number {
    const before = this.#recorded.length;
    this.#recorded = this.#recorded.filter((recorded) => recorded.tx !== tx);
    return before - this.#recorded.length;
  }

  /** Test control: the next emit rejects with `error` and records nothing, as a failed insert would. */
  failNext(error: Error = new Error('injected failure in emit')): void {
    this.#failures.push(error);
  }

  /** Test control: forgets every event. IDs keep increasing. */
  clear(): void {
    this.#recorded = [];
  }
}

/** Reads an event from a caller that may not be typed: JavaScript, a cast, JSON from a queue. */
function readInput(event: unknown): { type: EventType; data: unknown } {
  if (typeof event !== 'object' || event === null || !('type' in event) || !('data' in event)) {
    throw new TypeError('an event is { type, data } (20.1 row 6)');
  }
  const { type, data } = event;
  if (!isEventType(type)) throw new TypeError(`not an event in the catalog: ${String(type)} (20.1 row 6)`);
  return { type, data };
}

/** The organization a transaction runs as, or null for one outside any organization. */
function orgIdOf(tx: unknown): OrgId | null {
  if (typeof tx !== 'object' || tx === null || !('orgId' in tx)) return null;
  const { orgId } = tx;
  return typeof orgId === 'string' && orgId.length > 0 ? orgId : null;
}
