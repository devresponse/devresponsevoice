// A Mailer that records what it sends (10.6; email, 7.1). Like every vendor fake it is provisional
// until phase 0's recorded traffic replaces it (20.1 row 1).

import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import type { Mail, Mailer, MailReceipt } from '../vendors/mailer.ts';

type MailerMethod = 'send' | 'check';

export interface FakeMailerOptions {
  /** The adapter ID. Default `fake`. */
  id?: string;
}

/**
 * Records every mail it sends. A mail whose `idempotencyKey` was already sent resolves without
 * being sent again; a send that failed doesn't use up its key. A mail with no recipient is refused
 * as `invalid_request`, as the vendors refuse it. `check` sends nothing (13.4); it fails only as
 * planned.
 *
 * Test controls: `sent`, `sentTo`, `checkCount`, `failNext`, `failAlways`, `recover`.
 */
export class FakeMailer implements Mailer {
  readonly id: string;
  readonly #sent: Mail[] = [];
  readonly #keys = new Set<string>();
  readonly #failures = new FailurePlan<MailerMethod>();
  #checks = 0;

  constructor(options: FakeMailerOptions = {}) {
    this.id = options.id ?? 'fake';
  }

  /** Answers a receipt `<id>-<n>`, n counting the mails sent; nothing for a key already sent. */
  async send(mail: Mail): Promise<MailReceipt | undefined> {
    if (mail.idempotencyKey !== undefined && this.#keys.has(mail.idempotencyKey)) return undefined;
    this.#failures.throwIfPlanned(this.id, 'send');
    if (mail.to.length === 0) {
      throw new VendorError({
        kind: 'invalid_request',
        adapter: this.id,
        status: 400,
        message: 'a mail needs a recipient',
      });
    }
    this.#sent.push(copyMail(mail));
    if (mail.idempotencyKey !== undefined) this.#keys.add(mail.idempotencyKey);
    return { providerMessageId: `${this.id}-${this.#sent.length}` };
  }

  async check(): Promise<void> {
    this.#checks += 1;
    this.#failures.throwIfPlanned(this.id, 'check');
  }

  /** Test control: every mail sent, oldest first. */
  get sent(): Mail[] {
    return this.#sent.map(copyMail);
  }

  /** Test control: the mails sent to this address, oldest first. */
  sentTo(address: string): Mail[] {
    return this.#sent.filter((mail) => mail.to.includes(address)).map(copyMail);
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#checks;
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself. A send whose key was
   * already sent still resolves.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: MailerMethod } = {},
  ): void {
    this.#failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(failure: VendorFailureKind | VendorError = 'unavailable', options: { method?: MailerMethod } = {}): void {
    this.#failures.add(failure, options.method, Number.POSITIVE_INFINITY);
  }

  /** Test control: cancels every planned failure. */
  recover(): void {
    this.#failures.clear();
  }
}

function copyMail(mail: Mail): Mail {
  return {
    ...mail,
    to: [...mail.to],
    ...(mail.cc === undefined ? {} : { cc: [...mail.cc] }),
    ...(mail.references === undefined ? {} : { references: [...mail.references] }),
  };
}

/** Planned failures (a test control): the first rule that matches a call throws, until it runs out. */
class FailurePlan<M extends string> {
  #rules: Array<{ failure: VendorFailureKind | VendorError; method: M | undefined; left: number }> = [];

  add(failure: VendorFailureKind | VendorError, method: M | undefined, times: number): void {
    this.#rules.push({ failure, method, left: times });
  }

  clear(): void {
    this.#rules = [];
  }

  throwIfPlanned(adapter: string, method: M): void {
    const rule = this.#rules.find((r) => r.left > 0 && (r.method === undefined || r.method === method));
    if (rule === undefined) return;
    rule.left -= 1;
    if (typeof rule.failure !== 'string') throw rule.failure;
    throw new VendorError({ kind: rule.failure, adapter, message: `injected ${rule.failure} failure in ${method}` });
  }
}
