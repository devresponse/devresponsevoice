// FakeOutboundRoute: a scripted outbound route (10.6, 9.2) for the dialer's tests (W2-DIAL). It places
// nothing at any vendor: place returns the scripted results in order, then succeeds, and records every
// placement with the credentials its task carries (7.5 "Per call"), the termination it dials through
// on an engine-dials route, and the voicemail recording it asks the carrier to play on a carrier-dials
// route. Failures are results, never exceptions, as the interface requires.
// Like a route, place resolves as soon as the leg exists and never waits for it to ring: whether it
// rings is the dialer's to learn through DialerProgress (domains/dialer.ts), and the 10 s rule is the
// dialer's to apply (OutboundRoute.place). It keeps the legs placements left at its vendors (9.2): a
// success leaves one up until endLeg; a failed placement leaves none up, so the phone is never rung
// twice. Like the vendor fakes it is provisional (20.1 row 1): phase 0's recorded traffic may change
// what a route reports (P0-2).
//
// The fake is also the driver of its own vendor side, so outboundRouteContract runs against it in
// test/outbound-route.test.ts: it implements OutboundRouteDriver but for the credential store
// (`taskCredentials` and `saveNewKeys`), which the test holds. Test controls are its public methods
// after `place`; none is part of the OutboundRoute interface.

import type { E164 } from '../common.ts';
import type { OutboundRouteDialled, OutboundRouteDriver } from '../suites/outbound-route.ts';
import type { CarrierId } from '../vendors/carrier.ts';
import { credentialRef } from '../vendors/credentials.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';
import type { DialTask, OutboundRoute, PlaceFailureClass, PlaceResult } from '../vendors/outbound-route.ts';
import type { EngineId, SessionPlan } from '../vendors/voice-engine.ts';

/** How a FakeOutboundRoute (10.6, 4.2) is set up. */
export interface FakeOutboundRouteOptions {
  /** Default: from the method, engine and carrier, as in 4.2: `A-oa-tw`, `B-tw-oa`, `A-uv-tx`… */
  id?: string;
  /** Default `engine-dials` (Out-A). */
  method?: OutboundRoute['method'];
  /** Default `gpt-live`. */
  engine?: EngineId;
  /** Default `twilio`. */
  carrier?: CarrierId;
  /** Results for the first placements that reach the route's vendors, in order. */
  results?: readonly PlaceResult[];
}

/** One call to place (9.2), and what it returned. */
export interface FakeRoutePlacement {
  task: DialTask;
  plan: SessionPlan;
  result: PlaceResult;
}

/** A leg a placement created at the route's vendors (9.2; 8 `call_attempt_legs`). */
export interface FakeRouteLeg {
  legId: string;
  to: E164;
  /** Created, ringing or connected, and not hung up. */
  up: boolean;
}

/** Which of the task's credentials a failure is about (PlaceResult.credential). */
type FailureCredential = Extract<PlaceResult, { ok: false }>['credential'];

// The short names in route IDs (4.2). Telnyx has none in the design; `tx` follows W3-TX.
const ENGINE_CODES: Readonly<Record<EngineId, string>> = { 'gpt-live': 'oa', ultravox: 'uv', elevenlabs: 'el' };
const CARRIER_CODES: Readonly<Record<CarrierId, string>> = { twilio: 'tw', telnyx: 'tx' };

/** The kind a failure of each class reports unless the test names one (PlaceResult; 7.3). */
const DEFAULT_KINDS: Readonly<Record<PlaceFailureClass, VendorFailureKind>> = {
  pre_ring: 'unavailable',
  config: 'invalid_request',
  auth: 'auth',
  rate_limited: 'rate_limited',
};

/** A scripted OutboundRoute (10.6, 9.2) and the driver of its own vendor side. */
export class FakeOutboundRoute implements OutboundRoute, Omit<OutboundRouteDriver, 'taskCredentials' | 'saveNewKeys'> {
  readonly id: string;
  readonly method: OutboundRoute['method'];
  readonly engine: EngineId;
  readonly carrier: CarrierId;

  readonly #script: PlaceResult[] = [];
  readonly #placements: FakeRoutePlacement[] = [];
  readonly #dialled: OutboundRouteDialled[] = [];
  readonly #legs: FakeRouteLeg[] = [];

  constructor(options: FakeOutboundRouteOptions = {}) {
    this.method = options.method ?? 'engine-dials';
    this.engine = options.engine ?? 'gpt-live';
    this.carrier = options.carrier ?? 'twilio';
    const engine = ENGINE_CODES[this.engine];
    const carrier = CARRIER_CODES[this.carrier];
    this.id = options.id ?? (this.method === 'engine-dials' ? `A-${engine}-${carrier}` : `B-${carrier}-${engine}`);
    this.script(...(options.results ?? []));
  }

  /**
   * On an engine-dials route, a task with no termination answers `config` `invalid_request` at once,
   * and so does a task with no voicemail recording on a carrier-dials route: nothing is dialled, no
   * scripted result is used, and no credential is named (DialTask.termination,
   * DialTask.voicemailAudioUrl). Otherwise returns the next scripted result, or else a success: a leg
   * ID, and the engine's call ID on an engine-dials route or the carrier's on a carrier-dials route,
   * all numbered by placement. Every placement that reaches the vendors, but a scripted `config`
   * failure, counts as dialled, with both of the task's credentials, and the termination on an
   * engine-dials route or the voicemail recording on a carrier-dials route. A `pre_ring` `timeout` (the
   * create request timed out) leaves a leg the vendor created, which the route hangs up before
   * answering.
   */
  async place(task: DialTask, plan: SessionPlan): Promise<PlaceResult> {
    const n = this.#placements.length + 1;
    const legId = `${this.id}-leg-${n}`;
    const { termination, voicemailAudioUrl } = task;
    if (this.method === 'engine-dials' && termination === null) {
      return this.#placed(
        task,
        plan,
        this.#unconfigured("dials through the carrier's termination, and the task has none"),
      );
    }
    if (this.method === 'carrier-dials' && voicemailAudioUrl === null) {
      return this.#placed(
        task,
        plan,
        this.#unconfigured("plays the organization's voicemail recording on a machine, and the task has none"),
      );
    }
    const result: PlaceResult =
      this.#script.shift() ??
      (this.method === 'engine-dials'
        ? { ok: true, legId, engineCallId: `${this.id}-engine-call-${n}` }
        : { ok: true, legId, carrierCallId: `${this.id}-carrier-call-${n}` });
    if (result.ok || result.failureClass !== 'config') {
      this.#dialled.push({
        to: task.to,
        from: task.from,
        credentials: {
          engine: credentialRef(task.credentials.engine),
          carrier: credentialRef(task.credentials.carrier),
        },
        termination:
          this.method === 'engine-dials' && termination !== null
            ? {
                uri: termination.uri,
                username: termination.auth.username,
                password: termination.auth.password.reveal(),
              }
            : null,
        voicemailAudioUrl: this.method === 'carrier-dials' ? voicemailAudioUrl : null,
      });
    }
    if (result.ok) this.#legs.push({ legId: result.legId, to: task.to, up: true });
    else if (result.failureClass === 'pre_ring' && result.kind === 'timeout') {
      // The create request timed out, but the vendor may have created the leg: the route hangs it up
      // before it answers, so the dialer's next route never rings the phone a second time (9.2).
      this.#legs.push({ legId, to: task.to, up: false });
    }
    return this.#placed(task, plan, result);
  }

  // Test controls ----------------------------------------------------------------------------------

  /** Test control: queues results for the next placements that reach the vendors, after those already queued. */
  script(...results: PlaceResult[]): void {
    this.#script.push(...results.map((result) => ({ ...result })));
  }

  /**
   * Test control: queues a failure of this class (9.2), after any results already queued, with this
   * kind or the class's usual one (`pre_ring` unavailable, `config` invalid_request, `auth` auth,
   * `rate_limited` rate_limited), about this credential or the usual one (PlaceResult.credential): for
   * `auth` and kind `quota`, the credential of the vendor that creates the leg, the engine's on an
   * engine-dials route and the carrier's on a carrier-dials route; none for the other failures. Returns
   * true: the fake produces every failure.
   */
  failNextPlacement(
    failureClass: PlaceFailureClass,
    kind?: VendorFailureKind,
    credential?: FailureCredential,
    detail?: string,
  ): boolean {
    const failureKind = kind ?? DEFAULT_KINDS[failureClass];
    const legVendor = this.method === 'engine-dials' ? 'engine' : 'carrier';
    const usual: FailureCredential = failureClass === 'auth' || failureKind === 'quota' ? legVendor : null;
    this.script({
      ok: false,
      failureClass,
      kind: failureKind,
      credential: credential === undefined ? usual : credential,
      detail: detail ?? `scripted ${failureClass} failure`,
    });
    return true;
  }

  /** Test control: ends a leg, as when the call is over or the dialer hung it up. Unknown leg IDs are ignored. */
  endLeg(legId: string): void {
    for (const leg of this.#legs) if (leg.legId === legId) leg.up = false;
  }

  /** Test control: every placement, oldest first, failures included. */
  get placements(): FakeRoutePlacement[] {
    return this.#placements.map((placement) => ({
      ...placement,
      task: copyTask(placement.task),
      result: { ...placement.result },
    }));
  }

  /** Test control: every call the route's vendors were asked to dial, oldest first. */
  dialled(): OutboundRouteDialled[] {
    return this.#dialled.map((dialled) => ({
      to: dialled.to,
      from: dialled.from,
      credentials: { ...dialled.credentials },
      termination: dialled.termination === null ? null : { ...dialled.termination },
      voicemailAudioUrl: dialled.voicemailAudioUrl,
    }));
  }

  /** Test control: every leg created, oldest first. */
  get legs(): FakeRouteLeg[] {
    return this.#legs.map((leg) => ({ ...leg }));
  }

  /** Test control: how many legs are up now. */
  legsUp(): number {
    return this.#legs.filter((leg) => leg.up).length;
  }

  /** The `config` answer to a task this route can't place (DialTask): about neither credential. */
  #unconfigured(why: string): PlaceResult {
    return {
      ok: false,
      failureClass: 'config',
      kind: 'invalid_request',
      credential: null,
      detail: `${this.id} ${why}`,
    };
  }

  #placed(task: DialTask, plan: SessionPlan, result: PlaceResult): PlaceResult {
    this.#placements.push({ task: copyTask(task), plan, result: { ...result } });
    return { ...result };
  }
}

function copyTask(task: DialTask): DialTask {
  const { termination } = task;
  return {
    ...task,
    credentials: { ...task.credentials },
    termination: termination === null ? null : { ...termination, auth: { ...termination.auth } },
  };
}
