// The sms module's SmsService (contracts domains/sms.ts): texts out from the organization's numbers,
// and the carriers' `sms` webhooks call setup verified. `send` runs as the sms module in the caller's
// transaction (a nested inModule, port brief rule 3), so a text is stored, its event written and its
// job sent with the caller's own work, or not at all.

import {
  type E164,
  E164Schema,
  type OrgTransaction,
  type SmsCarrierEvent,
  type SmsFailure,
  type SmsSendInput,
  type SmsSendResult,
  type SmsService,
  type VerifiedHook,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type FailureCode, optedOut, sendJob, sendNow, setStatus } from './deliver.ts';
import type { SmsDeps } from './deps.ts';
import { emitMessage, maskCode, SMS_EVENTS } from './events.ts';
import { carrierEvent } from './inbound.ts';
import { scoped } from './scope.ts';
import { carrierFor, numberFor } from './sender.ts';
import { MESSAGE_ID_PREFIX, touchThread } from './threads.ts';

/** The longest text the service takes: ten segments of the longest kind. */
export const SMS_MAX_BODY_CHARS = 1_600;

function failure(code: FailureCode): SmsFailure {
  return code === 'unknown_outcome' ? 'carrier_error' : code;
}

export class PostgresSmsService implements SmsService {
  readonly #deps: SmsDeps;

  constructor(deps: SmsDeps) {
    this.#deps = deps;
  }

  async canSend(tx: OrgTransaction, input: { from?: E164 }): Promise<{ ok: true } | { ok: false; reason: SmsFailure }> {
    const number = await scoped(tx, (trx) => numberFor(trx, tx.orgId, { from: input.from }));
    if (number === null) return { ok: false, reason: 'no_sender' };
    const bound = await carrierFor(this.#deps, number);
    if (bound === null) return { ok: false, reason: 'carrier_unavailable' };
    const check = await this.#deps.limits().checkUse(tx, { kind: 'text_sent', paidBy: bound.paidBy });
    return check.allowed ? { ok: true } : { ok: false, reason: 'allowance' };
  }

  async send(tx: OrgTransaction, input: SmsSendInput): Promise<SmsSendResult> {
    if (!E164Schema.safeParse(input.to).success) throw new TypeError('send: `to` is not an E.164 number');
    if (input.from !== undefined && !E164Schema.safeParse(input.from).success) {
      throw new TypeError('send: `from` is not an E.164 number');
    }
    if (input.body.trim().length === 0) throw new TypeError('send: a text needs a body');
    if ([...input.body].length > SMS_MAX_BODY_CHARS) {
      throw new TypeError(`send: a text is at most ${SMS_MAX_BODY_CHARS} characters`);
    }
    if (!['verification', 'reply', 'notice'].includes(input.kind)) throw new TypeError('send: unknown kind');
    const deps = this.#deps;
    const now = deps.now();
    const source = input.replyId !== undefined ? { module: 'inbox', id: input.replyId } : (input.source ?? null);
    const stored = await scoped(tx, async (trx) => {
      const number = await numberFor(trx, tx.orgId, { from: input.from, to: input.to });
      if (number === null) return null;
      if (source?.module === 'inbox') {
        // One text per inbox reply: a reply asked for twice answers with the text it made.
        const earlier = await trx
          .selectFrom('sms.messages')
          .select(['id', 'status', 'carrier_message_id', 'segments', 'error_code'])
          .where('org_id', '=', tx.orgId)
          .where('source_module', '=', 'inbox')
          .where('source_id', '=', source.id)
          .executeTakeFirst();
        if (earlier !== undefined) return { number, earlier, id: earlier.id, blocked: false };
      }
      const thread = await touchThread(tx, trx, {
        orgId: tx.orgId,
        phoneNumberId: number.id,
        other: input.to,
        ...(input.contactId === undefined ? {} : { contactId: input.contactId }),
        at: now,
      });
      const id = newPrefixedId(MESSAGE_ID_PREFIX);
      await trx
        .insertInto('sms.messages')
        .values({
          id,
          org_id: tx.orgId,
          thread_id: thread.id,
          direction: 'outbound',
          body: input.kind === 'verification' ? maskCode(input.body) : input.body,
          status: 'queued',
          carrier: number.carrier,
          credential_id: number.credential_id,
          purpose: input.kind,
          sent_by_kind: input.sentBy?.kind ?? 'system',
          sent_by_id: input.sentBy?.id ?? null,
          source_module: source?.module ?? null,
          source_id: source?.id ?? null,
          occurred_at: now,
          status_at: now,
        })
        .execute();
      await emitMessage(tx, trx, SMS_EVENTS.messageQueued, id);
      const blocked = await optedOut(trx, tx.orgId, number.id, input.to);
      if (blocked) await setStatus(tx, trx, id, { status: 'failed', at: now, errorCode: 'opted_out' });
      return { number, earlier: undefined, id, blocked };
    });
    if (stored === null) return { status: 'failed', messageId: null, reason: 'no_sender' };
    const { number, earlier, id, blocked } = stored;
    if (earlier !== undefined) {
      if (earlier.status === 'failed') {
        return {
          status: 'failed',
          messageId: id,
          reason: failure((earlier.error_code ?? 'carrier_error') as FailureCode),
        };
      }
      if (earlier.carrier_message_id !== null) {
        return {
          status: 'sent',
          messageId: id,
          carrierMessageId: earlier.carrier_message_id,
          segments: earlier.segments,
        };
      }
      return { status: 'queued', messageId: id };
    }
    if (blocked) return { status: 'failed', messageId: id, reason: 'opted_out' };
    if (input.kind === 'verification') {
      const sent = await sendNow(tx, deps, {
        messageId: id,
        number,
        to: input.to,
        body: input.body,
        sourceModule: source?.module ?? null,
      });
      return sent.sent
        ? { status: 'sent', messageId: id, carrierMessageId: sent.carrierMessageId, segments: sent.segments }
        : { status: 'failed', messageId: id, reason: failure(sent.code) };
    }
    await scoped(tx, () => deps.jobs().send(sendJob, { orgId: tx.orgId, messageId: id }, { tx }));
    return { status: 'queued', messageId: id };
  }

  carrierEvent(input: { carrier: string; hook: VerifiedHook; event: SmsCarrierEvent }): Promise<void> {
    return carrierEvent(this.#deps, input);
  }
}
