// A cap on the transactions a runner copy's calls run at once (review item 15). Each held call's
// timers, polls and writes open transactions of their own; on a copy holding 200 calls, a tick would
// queue 200 of them on the pool at once, ahead of the sweep and the lease renewal. The limiter keeps
// the calls' work to a few connections less than the pool has, first come first served, so the
// sweeper and the renewal (which don't go through it) always find a connection.

export class Limiter {
  readonly #max: number;
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('a limiter needs at least 1 slot');
    this.#max = max;
  }

  /** Work running now. */
  get running(): number {
    return this.#running;
  }

  /** Work waiting for a slot. */
  get waiting(): number {
    return this.#waiting.length;
  }

  /** Runs `work` once a slot is free. `work` must not wait on the limiter itself (no nesting). */
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#max) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#running++;
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      // The slot passes straight to the next waiter, so the count stays as it is.
      if (next !== undefined) next();
      else this.#running--;
    }
  }
}
