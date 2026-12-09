// What a mailer does with `Mail.idempotencyKey` when its vendor has no idempotency keys (QUESTIONS.md
// Q3; contracts Q86). `email-ses` and `email-postmark` each hold the same copy of this file (Q1).
//
// The process remembers the keys it sent, for a day and at most 10,000 of them: a repeated key then
// resolves without sending, and a send of a key that is still in flight waits for it. A failed send
// leaves no key behind, so its retry is delivered. Another process, or this one after a restart,
// doesn't know the key, so across processes a repeat can be delivered twice: the guarantee is per
// process, and the suite's `idempotency-keys` feature is listed as skipped.

/** How long a sent key is remembered. */
export const SENT_KEY_TTL_MS = 24 * 60 * 60 * 1000;
/** How many sent keys are remembered at most; the oldest is forgotten first. */
export const SENT_KEY_LIMIT = 10_000;

export class SentKeys {
  readonly #now: () => Date;
  /** Sent keys and when each is forgotten, oldest first (a Map keeps insertion order). */
  readonly #sent = new Map<string, number>();
  readonly #inFlight = new Map<string, Promise<void>>();

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  /**
   * Runs `send` once for a key: resolves without running it when the key was sent, waits for a send
   * of the same key in flight, and remembers the key only when `send` resolves. With no key, runs it.
   */
  async once(key: string | undefined, send: () => Promise<void>): Promise<void> {
    if (key === undefined) return send();
    for (;;) {
      if (this.#wasSent(key)) return;
      const running = this.#inFlight.get(key);
      if (running === undefined) break;
      await running.catch(() => undefined);
    }
    const attempt = send().then(() => this.#remember(key));
    this.#inFlight.set(key, attempt);
    try {
      await attempt;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  #wasSent(key: string): boolean {
    const until = this.#sent.get(key);
    if (until === undefined) return false;
    if (until > this.#now().getTime()) return true;
    this.#sent.delete(key);
    return false;
  }

  #remember(key: string): void {
    this.#sent.delete(key);
    this.#sent.set(key, this.#now().getTime() + SENT_KEY_TTL_MS);
    while (this.#sent.size > SENT_KEY_LIMIT) {
      const oldest = this.#sent.keys().next().value;
      if (oldest === undefined) break;
      this.#sent.delete(oldest);
    }
  }
}
