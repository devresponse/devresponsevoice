// The runner role's call runner (6.2 "Call runner"; 4.4; 9.3): one per runner copy. A sweeper takes
// calls with no holder (new hand-overs) and calls whose lease lapsed (a crashed copy's), on a NOTIFY
// and on a timer behind it; the copy then renews the leases it holds, checks each call's timers and
// reads its commands and webhook events. `drain()` stops taking calls and resolves once the copy
// holds none, which a deploy waits for (9.3).

import type { Services } from '@devresponse/voice-api-kit';
import { type CallId, DEAD_MANS_SWITCHES } from '@devresponse/voice-contracts';
import { reportDeadMansSwitch } from '@devresponse/voice-db';
import { HeldCall } from './call.ts';
import { env } from './env.ts';
import { EVENTS_CHANNEL, HANDOFF_CHANNEL } from './handoff.ts';
import { claimCalls, renewLeases } from './leases.ts';
import { Limiter } from './limiter.ts';
import { DEFAULT_TIMINGS, type RunnerTimings } from './timing.ts';
import { errorName } from './util.ts';

export interface CallRunnerOptions {
  services: Services;
  /** This copy's name in `call_state.holder`. Default: `runner-` and a random suffix, new at each start. */
  holder?: string;
  /** Overrides of DEFAULT_TIMINGS; tests pass shorter ones. */
  timings?: Partial<RunnerTimings>;
  /** Client delegation (10.2). Default: env RUNNER_CLIENT_DELEGATION, off. */
  delegation?: boolean;
  /** The most calls this copy holds at once (QUESTIONS.md Q4). Default 200. */
  maxCalls?: number;
  /**
   * The most transactions the calls this copy holds run at once (review item 15): a few less than the
   * pool's connections (DATABASE_POOL_MAX), so the sweep and the lease renewal always find one.
   * Default DEFAULT_MAX_TRANSACTIONS.
   */
  maxTransactions?: number;
  /**
   * Whether the copy runs its own timers. Default true. Tests that move a clock by hand pass false and
   * call `sweep`, `renew`, `tick` and `poll` themselves.
   */
  timers?: boolean;
}

export const DEFAULT_MAX_CALLS = 200;
/** The pool's default size (DATABASE_POOL_MAX, 10) less two, for the sweep and the lease renewal. */
export const DEFAULT_MAX_TRANSACTIONS = 8;

export class CallRunner {
  readonly holder: string;
  readonly timings: RunnerTimings;
  readonly #services: Services;
  readonly #delegation: boolean;
  readonly #maxCalls: number;
  readonly #timers: boolean;
  readonly #limiter: Limiter;
  readonly #calls = new Map<CallId, HeldCall>();
  readonly #intervals: Array<ReturnType<typeof setInterval>> = [];
  readonly #unlisten: Array<() => Promise<void>> = [];
  #draining = false;
  #stopped = false;
  #sweeping: Promise<number> | null = null;
  /** When this copy last reported the `lease_sweeper` switch (epoch ms). */
  #beatAt = Number.NEGATIVE_INFINITY;
  #drained: Array<() => void> = [];

  constructor(options: CallRunnerOptions) {
    this.#services = options.services;
    this.holder = options.holder ?? `runner-${randomSuffix()}`;
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings };
    this.#delegation = options.delegation ?? env.read().RUNNER_CLIENT_DELEGATION;
    this.#maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
    this.#timers = options.timers ?? true;
    this.#limiter = new Limiter(options.maxTransactions ?? DEFAULT_MAX_TRANSACTIONS);
  }

  /** The calls this copy holds now. */
  get held(): CallId[] {
    return [...this.#calls.keys()];
  }

  get draining(): boolean {
    return this.#draining;
  }

  /** Listens for hand-overs and webhook events, sweeps once, and starts the timers. */
  async start(): Promise<void> {
    const { notifications } = this.#services;
    this.#unlisten.push(
      await notifications.listen(HANDOFF_CHANNEL, {
        onNotify: () => void this.sweep(),
        onReconnect: () => void this.sweep(),
      }),
      await notifications.listen(EVENTS_CHANNEL, {
        onNotify: (callId) => void this.#calls.get(callId)?.poll(),
        onReconnect: () => void this.poll(),
      }),
    );
    await this.sweep();
    if (!this.#timers) return;
    // Each timer waits for its last run to end before starting another (review item 15): a slow
    // database or vendor never piles runs up.
    const every = (ms: number, work: () => Promise<unknown>) => {
      let running = false;
      this.#intervals.push(
        setInterval(() => {
          if (running) return;
          running = true;
          void work()
            .catch(() => undefined)
            .finally(() => {
              running = false;
            });
        }, ms),
      );
    };
    every(this.timings.sweepMs, () => this.sweep());
    every(this.timings.renewMs, () => this.renew());
    every(this.timings.tickMs, () => this.tick());
    every(this.timings.pollMs, () => this.poll());
  }

  /**
   * Takes calls with no holder or a lapsed lease, up to `maxCalls`, and starts following each. Takes
   * none while draining or stopped. Resolves to the number taken.
   */
  sweep(): Promise<number> {
    if (this.#sweeping !== null) return this.#sweeping;
    this.#sweeping = this.#sweep().finally(() => {
      this.#sweeping = null;
    });
    return this.#sweeping;
  }

  async #sweep(): Promise<number> {
    if (this.#draining || this.#stopped) return 0;
    let claimed: Awaited<ReturnType<typeof claimCalls>>;
    try {
      claimed = await claimCalls(
        this.#services.db,
        this.holder,
        this.timings.leaseMs,
        this.#maxCalls - this.#calls.size,
      );
    } catch (error) {
      this.#services.logger.error('the sweep failed', { error: errorName(error) });
      return 0;
    }
    for (const lease of claimed) {
      const call = new HeldCall({
        services: this.#services,
        holder: this.holder,
        orgId: lease.orgId,
        callId: lease.callId,
        epoch: lease.epoch,
        state: lease.state,
        timings: this.timings,
        delegation: this.#delegation,
        limiter: this.#limiter,
        onDone: (done) => this.#done(done),
      });
      this.#calls.set(lease.callId, call);
      this.#services.logger.info('call taken', { org_id: lease.orgId, call_id: lease.callId, epoch: lease.epoch });
    }
    await Promise.all(claimed.map((lease) => this.#calls.get(lease.callId)?.start()));
    // 13.4 "Detection": a beat after a sweep that reached the database, at most once a minute per
    // copy. Reporting never throws; a report that can't be saved lets the switch go stale and page.
    const now = this.#services.now().getTime();
    if (now - this.#beatAt >= DEAD_MANS_SWITCHES.lease_sweeper.everyMs) {
      this.#beatAt = now;
      await reportDeadMansSwitch(this.#services.db, 'lease_sweeper');
    }
    return claimed.length;
  }

  /**
   * Renews every lease this copy holds in one statement, beside the calls' work queues, so a call
   * whose work is slow keeps its lease (review item 15); a call whose lease was taken stops here. Then
   * each call saves its state with a fenced write, in its queue.
   */
  async renew(): Promise<void> {
    const held = [...this.#calls.values()];
    if (held.length === 0) return;
    let renewed: Set<CallId>;
    try {
      renewed = await renewLeases(this.#services.db, this.holder, this.timings.leaseMs, held);
    } catch (error) {
      this.#services.logger.error('renewing the leases failed', { error: errorName(error) });
      renewed = new Set(held.map((call) => call.callId));
    }
    for (const call of held) if (!renewed.has(call.callId)) call.leaseLost();
    await Promise.all(held.filter((call) => call.active).map((call) => call.save()));
  }

  /** Checks every held call's timers. */
  async tick(): Promise<void> {
    await Promise.all([...this.#calls.values()].map((call) => call.tick()));
  }

  /** Reads every held call's commands, keypad check and webhook events. */
  async poll(): Promise<void> {
    await Promise.all([...this.#calls.values()].map((call) => call.poll()));
  }

  /**
   * Drain mode (9.3): takes no new calls, keeps following the ones it holds to their end, and resolves
   * once it holds none. The server calls it on SIGTERM, then `stop()`.
   */
  drain(): Promise<void> {
    this.#draining = true;
    this.#services.logger.info('draining', { holder: this.holder, calls: this.#calls.size });
    if (this.#calls.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drained.push(resolve));
  }

  /**
   * Stops the timers and listeners. Calls still held are abandoned without a write, as a crash would
   * leave them, so another copy takes them once their leases lapse (9.3).
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    for (const interval of this.#intervals.splice(0)) clearInterval(interval);
    for (const unlisten of this.#unlisten.splice(0)) await unlisten().catch(() => undefined);
    await this.#sweeping?.catch(() => 0);
    await Promise.all([...this.#calls.values()].map((call) => call.abandon()));
  }

  #done(call: HeldCall): void {
    if (this.#calls.get(call.callId) === call) this.#calls.delete(call.callId);
    if (this.#calls.size === 0) for (const resolve of this.#drained.splice(0)) resolve();
  }
}

/** The server's factory for the runner role: one per process. */
export function createCallRunner(options: CallRunnerOptions): CallRunner {
  return new CallRunner(options);
}

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
