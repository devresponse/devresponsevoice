// An in-memory SmsService (W2-SMS; domains/sms.ts) for the tests of call setup and caller
// verification, which hand texts to the sms module and pass it the carrier's `sms` webhooks. It keeps,
// per organization (`tx.orgId`), every text it was asked to send, with the body as given, and every
// carrier event it was passed. Deterministic: IDs come from a counter (`sms_1`, `sms_2`…); no clock and
// no timers of its own.
//
// Test controls: `refuse` (what `canSend` answers for an organization), `failSends` (what `send`
// answers instead of sending), `sent`, `events`.

import { E164Schema, type OrgId, type OrgTransaction } from '../common.ts';
import type { SmsCarrierEvent, SmsFailure, SmsSendInput, SmsSendResult, SmsService } from '../domains/sms.ts';
import type { VerifiedHook } from '../vendors/http.ts';

/** A text the fake was asked to send, with the organization and what it answered. */
export interface FakeSmsText extends SmsSendInput {
  orgId: OrgId;
  messageId: string;
  status: SmsSendResult['status'];
}

/** A carrier event the fake was passed. */
export interface FakeSmsCarrierEvent {
  carrier: string;
  hook: VerifiedHook;
  event: SmsCarrierEvent;
}

export class FakeSmsService implements SmsService {
  readonly #texts: FakeSmsText[] = [];
  readonly #events: FakeSmsCarrierEvent[] = [];
  readonly #refusals = new Map<OrgId, SmsFailure>();
  readonly #failures = new Map<OrgId, SmsFailure>();
  #next = 0;

  async canSend(tx: OrgTransaction): Promise<{ ok: true } | { ok: false; reason: SmsFailure }> {
    const reason = this.#refusals.get(tx.orgId);
    return reason === undefined ? { ok: true } : { ok: false, reason };
  }

  /**
   * Keeps the text and answers `sent` for a verification code, `queued` for anything else, unless
   * `refuse` or `failSends` was set for the organization: then `failed` with that reason, and nothing
   * is kept as sent. Refuses a `to` that isn't E.164 and an empty body with a TypeError.
   */
  async send(tx: OrgTransaction, input: SmsSendInput): Promise<SmsSendResult> {
    if (!E164Schema.safeParse(input.to).success) throw new TypeError(`${input.to} is not E.164`);
    if (input.body.trim().length === 0) throw new TypeError('a text needs a body');
    const reason = this.#refusals.get(tx.orgId) ?? this.#failures.get(tx.orgId);
    this.#next += 1;
    const messageId = `sms_${this.#next}`;
    if (reason !== undefined) return { status: 'failed', messageId, reason };
    const status = input.kind === 'verification' ? 'sent' : 'queued';
    this.#texts.push({ ...input, orgId: tx.orgId, messageId, status });
    return status === 'sent'
      ? { status, messageId, carrierMessageId: `carrier_${messageId}`, segments: 1 }
      : { status, messageId };
  }

  async carrierEvent(input: { carrier: string; hook: VerifiedHook; event: SmsCarrierEvent }): Promise<void> {
    this.#events.push({ carrier: input.carrier, hook: input.hook, event: input.event });
  }

  /** Test control: `canSend` and `send` refuse texts of the organization for this reason; null lifts it. */
  refuse(orgId: OrgId, reason: SmsFailure | null): void {
    if (reason === null) this.#refusals.delete(orgId);
    else this.#refusals.set(orgId, reason);
  }

  /** Test control: `send` fails for the organization (as a carrier that fails); null lifts it. */
  failSends(orgId: OrgId, reason: SmsFailure | null): void {
    if (reason === null) this.#failures.delete(orgId);
    else this.#failures.set(orgId, reason);
  }

  /** Test control: the texts sent or queued, oldest first; one organization's when given. */
  sent(orgId?: OrgId): FakeSmsText[] {
    return this.#texts.filter((text) => orgId === undefined || text.orgId === orgId).map((text) => ({ ...text }));
  }

  /** Test control: the carrier events passed, oldest first. */
  events(): FakeSmsCarrierEvent[] {
    return [...this.#events];
  }
}
