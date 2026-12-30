// One-time codes a system outside Voice asks an organization's number to deliver, by text or by an
// automated call (QUESTIONS.md Q280), such as the code that proves who runs a business on allopages.com.
// Whoever asks makes the code and checks it; Voice only delivers it and says what became of it. It is
// not caller verification (CallerVerification), which checks a person on a call with an agent.
//
// Implemented by modules/calls/messages (code-messages.ts); reached with `domain(services, 'codeMessages')`.

import { z } from 'zod';
import type { OrgTransaction } from '../common.ts';
import type { CarrierEvent, CarrierId } from '../vendors/carrier.ts';
import { PROBE_LANGUAGES } from '../vendors/carrier.ts';
import type { VerifiedHook, WebhookResponse } from '../vendors/http.ts';

export const CODE_MESSAGES = {
  /** The longest words around the code: three text segments, or about 30 seconds of speech. */
  MAX_TEXT_CHARS: 480,
  /** How long a code works when the caller doesn't say, and at most. */
  EXPIRES_DEFAULT_SECONDS: 600,
  EXPIRES_MAX_SECONDS: 3_600,
  /** Messages to one number, and from one organization, in 24 hours (QUESTIONS.md Q280). */
  PER_NUMBER_PER_DAY: 5,
  PER_ORG_PER_DAY: 500,
  KEEP_DAYS: 30,
} as const;

export const CodeMessageChannelSchema = z.enum(['text', 'call']);
export type CodeMessageChannel = z.infer<typeof CodeMessageChannelSchema>;

export const CodeMessageStatusSchema = z.enum(['queued', 'sending', 'sent', 'delivered', 'failed']);
export type CodeMessageStatus = z.infer<typeof CodeMessageStatusSchema>;

export const CodeMessageLanguageSchema = z.enum(PROBE_LANGUAGES);

/**
 * Why a message failed:
 * - `expired`: the code's time was over before the message left.
 * - `no_sender`, `carrier_unavailable`, `allowance`, `opted_out`, `carrier_error`: as SmsFailure; for a
 *   call, `carrier_unavailable` also covers a carrier that places no code calls and an edge with no
 *   public address.
 * - `undelivered`: the carrier took the text and couldn't deliver it.
 * - `busy`, `no_answer`, `call_failed`: the call didn't reach anyone.
 * - `not_heard`: somebody or something answered, and nobody asked for the code.
 * - `refused`: the person pressed 9: it isn't for them. The code wasn't said.
 * - `unknown_outcome`: Voice stopped while sending. It may have gone, so it isn't sent again.
 */
export const CodeMessageFailureSchema = z.enum([
  'expired',
  'no_sender',
  'carrier_unavailable',
  'allowance',
  'opted_out',
  'carrier_error',
  'undelivered',
  'busy',
  'no_answer',
  'call_failed',
  'not_heard',
  'refused',
  'unknown_outcome',
]);
export type CodeMessageFailure = z.infer<typeof CodeMessageFailureSchema>;

/** `no`: the person said it isn't them (NO to a text, 9 on a call). `stop`: they opted out of texts. */
export const CodeMessageReplySchema = z.enum(['no', 'stop']);
export type CodeMessageReply = z.infer<typeof CodeMessageReplySchema>;

/** The webhook events of a code call: a key, or the call's status. */
export type CodeCallEvent = Extract<CarrierEvent, { type: 'code.key' | 'call.status' }>;

export interface CodeMessageService {
  /** Delivers one queued message; `calls.code_message_send` runs it. Sends at most once, whatever fails. */
  deliver(orgId: string, id: string): Promise<void>;
  /**
   * A code call's webhook, its signature already checked by call setup. Answers what the carrier does
   * next, or null when it takes no answer. An event that names no call of the webhook's own account is
   * dropped with a log line. Never logs a number or a code.
   */
  carrierEvent(input: {
    carrier: CarrierId;
    hook: VerifiedHook;
    event: CodeCallEvent;
  }): Promise<WebhookResponse | null>;
  /** A text's new status, by its ID in the sms module. */
  textStatus(tx: OrgTransaction, smsMessageId: string, status: string): Promise<void>;
  /** A text received from this number: NO or an opt-out answers the last code texted to it. */
  textReceived(tx: OrgTransaction, from: string, body: string, at: Date): Promise<void>;
}
