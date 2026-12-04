// An in-memory DialerProgress (W2-DIAL; 9.2, OUT-7) for the tests of the runner and call setup, which
// report the progress of the legs the dialer placed, and of anything that reads that progress back. It
// keeps, per organization (`tx.orgId`, 12), the legs a test adds to each call, the progress each leg
// reached, and every report it was given. Deterministic: no clock and no timers of its own.

import type { CallId, OrgId, OrgTransaction } from '../common.ts';
import type { DialerProgress, LegProgress, LegProgressReport, LegRef } from '../domains/dialer.ts';

/** A leg as FakeDialerProgress keeps it. */
interface FakeLeg {
  /** Its name: the kind of ID it was added with, and the ID (`legKey`). */
  key: string;
  /** Null until a report moves it. */
  progress: LegProgress | null;
}

/**
 * How far each progress shows a leg got: it rang, then it was answered (9.2). A failure is placed by
 * its phase (FAILED_IN).
 */
const REACHED = { ringing: 1, answered: 2 } as const;

/** How far a failure in each phase shows the leg got: nowhere before ringing, then as REACHED. */
const FAILED_IN = { pre_ring: 0, ringing: 1, after_answer: 2 } as const;

/**
 * DialerProgress in memory (W2-DIAL). `report` follows domains/dialer.ts:
 * - the leg is looked up among the calls of the transaction's organization only, by the report's
 *   call and by the kind of ID its LegRef names: an engine call ID never names a leg added by its
 *   carrier call ID. A report for a leg not added yet is kept for that organization's call and
 *   applied, in the order the reports came, when `addLeg` adds the leg; it moves no other leg, and a
 *   report in another organization's transaction never reaches this organization's legs;
 * - a report whose `eventId` the organization already reported changes nothing, whatever it says and
 *   whichever leg or call it names, and whether the first report moved a leg, was kept or changed
 *   nothing; another organization's report with the same event ID is another event (10.1; 12);
 * - progress only moves forward: ringing, then answered, then a failure in the phase the leg reached
 *   or a later one. A late `ringing` after the answer, and a failure in an earlier phase than the leg
 *   reached, change nothing. A failure is final: nothing changes a failed leg, not even a failure in a
 *   later phase (the reading this fake takes; see the suite);
 * - it refuses nothing: every report resolves.
 *
 * Test controls: `addLeg`, `progressOf`, `reportsOf`.
 */
export class FakeDialerProgress implements DialerProgress {
  readonly #calls = new Map<OrgId, Map<CallId, FakeLeg[]>>();
  readonly #reports = new Map<OrgId, LegProgressReport[]>();
  /** The event IDs reported in each organization's transactions, whatever they did (10.1; 12). */
  readonly #events = new Map<OrgId, Set<string>>();
  /** Reports for legs not added yet, per organization and call, in the order they came. */
  readonly #held = new Map<OrgId, Map<CallId, LegProgressReport[]>>();

  async report(tx: OrgTransaction, report: LegProgressReport): Promise<void> {
    this.#reportsIn(tx.orgId).push(structuredClone(report));
    const events = this.#eventsIn(tx.orgId);
    if (events.has(report.eventId)) return;
    events.add(report.eventId);
    const key = legKey(report.leg);
    const leg = this.#calls
      .get(tx.orgId)
      ?.get(report.callId)
      ?.find((candidate) => candidate.key === key);
    if (leg === undefined) {
      this.#heldFor(tx.orgId, report.callId).push(structuredClone(report));
      return;
    }
    apply(leg, report);
  }

  /**
   * Test control: a leg the dialer placed for the organization's call, named by the vendor's ID for
   * it, as the dialer records it once `place` answers `ok` (8 `call_attempt_legs`;
   * OutboundRoute.place). Adds the call when it has no leg yet, and keeps its other legs. The leg
   * starts with no progress, then takes the reports kept for it, in the order they came. Throws a
   * TypeError for a LegRef that doesn't name exactly one ID, and an Error for a leg the call already
   * has.
   */
  addLeg(orgId: OrgId, callId: CallId, leg: LegRef): void {
    const key = checkedLegKey(leg);
    const calls = this.#callsOf(orgId);
    const legs = calls.get(callId) ?? [];
    if (legs.some((existing) => existing.key === key)) throw new Error(`call ${callId} of ${orgId} already has ${key}`);
    const added: FakeLeg = { key, progress: null };
    legs.push(added);
    calls.set(callId, legs);
    const held = this.#heldFor(orgId, callId);
    const kept = held.filter((report) => legKey(report.leg) !== key);
    for (const report of held) if (legKey(report.leg) === key) apply(added, report);
    held.splice(0, held.length, ...kept);
  }

  /**
   * Test control: the progress the leg reached; null when it has none yet, or when the organization's
   * call has no such leg. A copy.
   */
  progressOf(orgId: OrgId, callId: CallId, leg: LegRef): LegProgress | null {
    const key = legKey(leg);
    const found = this.#calls
      .get(orgId)
      ?.get(callId)
      ?.find((candidate) => candidate.key === key);
    return found === undefined || found.progress === null ? null : structuredClone(found.progress);
  }

  /**
   * Test control: every report made in the organization's transactions, oldest first, including those
   * ignored, as given: what the runner or call setup reported. Copies.
   */
  reportsOf(orgId: OrgId): LegProgressReport[] {
    return (this.#reports.get(orgId) ?? []).map((report) => structuredClone(report));
  }

  #callsOf(orgId: OrgId): Map<CallId, FakeLeg[]> {
    let calls = this.#calls.get(orgId);
    if (calls === undefined) {
      calls = new Map();
      this.#calls.set(orgId, calls);
    }
    return calls;
  }

  #heldFor(orgId: OrgId, callId: CallId): LegProgressReport[] {
    let calls = this.#held.get(orgId);
    if (calls === undefined) {
      calls = new Map();
      this.#held.set(orgId, calls);
    }
    let reports = calls.get(callId);
    if (reports === undefined) {
      reports = [];
      calls.set(callId, reports);
    }
    return reports;
  }

  #eventsIn(orgId: OrgId): Set<string> {
    let events = this.#events.get(orgId);
    if (events === undefined) {
      events = new Set();
      this.#events.set(orgId, events);
    }
    return events;
  }

  #reportsIn(orgId: OrgId): LegProgressReport[] {
    let reports = this.#reports.get(orgId);
    if (reports === undefined) {
      reports = [];
      this.#reports.set(orgId, reports);
    }
    return reports;
  }
}

/** Applies one new event's report to its leg, only forward (domains/dialer.ts). */
function apply(leg: FakeLeg, report: LegProgressReport): void {
  if (movesForward(leg.progress, report.progress)) leg.progress = structuredClone(report.progress);
}

/**
 * Whether `next` moves a leg at `current` forward (domains/dialer.ts): anything moves a leg with no
 * progress; nothing moves a failed one; otherwise an answer moves a ringing leg, and a failure moves
 * it when its phase is the one the leg reached or a later one.
 */
function movesForward(current: LegProgress | null, next: LegProgress): boolean {
  if (current === null) return true;
  if (current.kind === 'failed') return false;
  const reached = REACHED[current.kind];
  return next.kind === 'failed' ? FAILED_IN[next.phase] >= reached : REACHED[next.kind] > reached;
}

/** The leg a LegRef names: the kind of ID is part of the name (`engine:<id>` or `carrier:<id>`). */
function legKey(leg: LegRef): string {
  return leg.engineCallId !== undefined ? `engine:${leg.engineCallId}` : `carrier:${leg.carrierCallId}`;
}

/** legKey, for a LegRef that names exactly one non-empty ID; a TypeError otherwise. */
function checkedLegKey(leg: LegRef): string {
  const ids = [leg.engineCallId, leg.carrierCallId].filter((id) => id !== undefined);
  const [id] = ids;
  if (ids.length !== 1 || typeof id !== 'string' || id.length === 0) {
    throw new TypeError('a leg is named by one ID: its engine call ID or its carrier call ID (LegRef)');
  }
  return legKey(leg);
}
