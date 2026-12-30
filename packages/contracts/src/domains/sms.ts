// Text messages on the organization's numbers (db/README.md "sms"; Yuri, 28 December 2026: each
// channel a module of its own). Implemented by the sms module (modules/sms/service, W2-SMS); other
// modules reach it with `domain(services, 'sms')`.
//
// - `send` texts a person from one of the organization's numbers. It runs as the sms module inside the
//   caller's transaction (a nested inModule): the text is an `sms.messages` row from that moment, in a
//   thread per business number and other number. A verification code goes out at once, so the caller
//   knows whether it went (caller verification answers `unavailable` otherwise); anything else is
//   queued and sent by the sms module's job, and its outcome comes back as `sms.message.updated.v1`.
// - Texts go out through the carrier and the account that hold the sending number
//   (`core.phone_numbers.carrier`, `.credential_id`), never the active `carrier` binding, and never
//   move to another carrier while that one is down (vendors/carrier.ts; review items 64, 65).
// - `carrierEvent` takes what a carrier's `sms` webhook said, once call setup has checked its
//   signature: a text received (stored, and an opt-out word withdraws consent to texts) or a text's
//   status (stored, and what it costs corrected).
// - A text costs AI credits: held before it goes, charged once the carrier took it, for the segments the
//   carrier counted; a text received is charged too (BillingLimits.holdUse, countUse).

import type { ContactId, E164, OrgTransaction } from '../common.ts';
import type { CarrierEvent, CarrierId } from '../vendors/carrier.ts';
import type { VerifiedHook } from '../vendors/http.ts';

/** Why a text goes out: a caller's verification code, a reply from the team, or a notice. */
export type SmsPurpose = 'verification' | 'reply' | 'notice';

export const SMS_PURPOSES: readonly SmsPurpose[] = ['verification', 'reply', 'notice'];

/**
 * The `source.module` of a claim code AlloPages has Voice text to a business (`/v1/code-messages`). Such
 * a text costs no credits and is never refused for want of them: the business isn't a customer yet
 * (docs/design/billing-design.md).
 */
export const SMS_CLAIM_CODE_SOURCE = 'code_messages';

/** Who sent a text: a person on the team, the AI agent, or the system. */
export interface SmsSender {
  kind: 'staff' | 'agent' | 'system';
  id: string | null;
}

export interface SmsSendInput {
  /** The person's number. */
  to: E164;
  /**
   * The text. For `verification` it carries the code, which is never stored: the stored body, and
   * every event's preview, show each digit as `•` (codes are the only digits in a code text).
   */
  body: string;
  kind: SmsPurpose;
  /**
   * The organization's number to send from: for a verification code, the number on the call. Left
   * out: the number of the thread with `to` that wrote last, else the organization's first number
   * that can text, else its first number.
   */
  from?: E164;
  /** The inbox reply this text answers (inbox.reply.requested.v1 `reply_id`): one text per reply. */
  replyId?: string;
  /** The contact the text is for; left out, the thread's contact, or the one core gives `to`. */
  contactId?: ContactId | null;
  sentBy?: SmsSender;
  /** What asked for it, such as `{ module: 'calls', id: <call ID> }` for a verification code. */
  source?: { module: string; id: string };
}

/**
 * Why a text can't go, or didn't:
 * - `no_sender`: the organization has no such number (or none at all).
 * - `carrier_unavailable`: the carrier or account that holds the number can't be used now (no
 *   adapter coded for it, its credential removed or unreadable).
 * - `allowance`: the organization has no credits left for the text, or its tier has no texts
 *   (BillingLimits.checkUse, holdUse).
 * - `opted_out`: the person replied STOP to this number.
 * - `carrier_error`: the carrier refused or failed the send.
 */
export type SmsFailure = 'no_sender' | 'carrier_unavailable' | 'allowance' | 'opted_out' | 'carrier_error';

export type SmsSendResult =
  | { status: 'queued'; messageId: string }
  | { status: 'sent'; messageId: string; carrierMessageId: string; segments: number | null }
  | { status: 'failed'; messageId: string | null; reason: SmsFailure };

/** The webhook events the sms module handles (CarrierEvent's `sms.received` and `sms.status`). */
export type SmsCarrierEvent = Extract<CarrierEvent, { type: 'sms.received' | 'sms.status' }>;

/** Implemented by W2-SMS (modules/sms/service). */
export interface SmsService {
  /**
   * Whether a text could go from `from` (as `send` picks it when left out) now: the number is the
   * organization's, the carrier and account that hold it can be used, and the limits allow one more
   * text. Writes nothing. Caller verification asks it before it spends an attempt.
   */
  canSend(tx: OrgTransaction, input: { from?: E164 }): Promise<{ ok: true } | { ok: false; reason: SmsFailure }>;
  /**
   * Texts `to`, as the sms module inside the caller's transaction: a `sms.messages` row (outgoing,
   * `queued`), `sms.message.queued.v1`, then for `verification` the send itself, at once, which sets the
   * row `sent` or `failed` (`sms.message.updated.v1`) and charges its segments; for any other kind the
   * `sms.send` job, sent in the same transaction. A text to a number that replied STOP to the sending
   * number is stored `failed` (`opted_out`) and never sent. With no such number nothing is stored and
   * the answer is `failed` (`no_sender`). Throws only for a bad input (a TypeError) or a database error.
   */
  send(tx: OrgTransaction, input: SmsSendInput): Promise<SmsSendResult>;
  /**
   * A carrier's `sms` webhook event, its signature already checked by call setup. Opens its own
   * transactions: the organization is the one whose number the text was sent to (`sms.received`) or
   * from (`sms.status`, by the status URL's `number`), and only when the webhook's credential is the
   * account that holds that number; anything else is dropped with a log line. Never logs a body or a
   * number.
   */
  carrierEvent(input: { carrier: CarrierId | string; hook: VerifiedHook; event: SmsCarrierEvent }): Promise<void>;
}
