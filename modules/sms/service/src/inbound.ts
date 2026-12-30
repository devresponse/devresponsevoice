// A carrier's `sms` webhook, once call setup has checked its signature (contracts SmsService
// .carrierEvent; 10.1; briefs QUESTIONS.md Q18). Each event is applied in the organization of the
// business number it names, and only when the webhook's credential is the account that holds that
// number (7.1; review item 65; Q265): the operator's default account holds every organization's
// numbers, so the number alone proves nothing.
//
// - `sms.received`: the text is stored in its thread (sms.threads, sms.messages), with the contact core
//   gives the number. A text that is only an opt-out word (words.ts) puts the number on this business
//   number's STOP list (sms.opt_outs) and withdraws consent to texts, for every purpose (11.3
//   "Opt-out"), through the consent service. START or UNSTOP takes it off the list again.
//   Its segments cost credits (credits.ts), and it is kept also when none are left.
// - `sms.status`: the text's status moves forward (sent, delivered, undelivered, failed), and what it
//   cost is corrected to the segments the carrier settled; a text that failed costs nothing, one that
//   went but wasn't delivered stays charged, as the carrier charges it.
//
// A webhook the carrier sends twice is applied once: a received text by its carrier message ID, a
// status because it never moves a text backwards and a recount replaces the count. Log lines never
// carry a body or a number.

import {
  CARRIER_STATUS_URL_PARAMS,
  E164Schema,
  type OrgTransaction,
  paidBy,
  type SmsCarrierEvent,
  type VerifiedHook,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { countSent, estimateSegments, textUse } from './credits.ts';
import type { SmsDeps } from './deps.ts';
import { emitMessage, emitThread, SMS_EVENTS } from './events.ts';
import { scoped } from './scope.ts';
import { MESSAGE_ID_PREFIX, touchThread } from './threads.ts';
import { isOptIn, isOptOut, keywordOf } from './words.ts';

type Received = Extract<SmsCarrierEvent, { type: 'sms.received' }>;
type Status = Extract<SmsCarrierEvent, { type: 'sms.status' }>;

export async function carrierEvent(
  deps: SmsDeps,
  input: { carrier: string; hook: VerifiedHook; event: SmsCarrierEvent },
): Promise<void> {
  if (input.event.type === 'sms.received') return received(deps, input.carrier, input.hook, input.event);
  return status(deps, input.carrier, input.hook, input.event);
}

interface HeldNumber {
  id: string;
  org_id: string;
}

/**
 * The organization's number `e164`, read as the platform, when the webhook's credential is the account
 * that holds it; null otherwise.
 */
async function heldNumber(deps: SmsDeps, e164: string, hook: VerifiedHook): Promise<HeldNumber | null> {
  if (!E164Schema.safeParse(e164).success) return null;
  const number = await withPlatform(deps.db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('core.phone_numbers')
        .select(['id', 'org_id', 'credential_id'])
        .where('e164', '=', e164)
        .executeTakeFirst(),
    ),
  );
  return number !== undefined && number.credential_id === hook.credential.id
    ? { id: number.id, org_id: number.org_id }
    : null;
}

async function received(deps: SmsDeps, carrier: string, hook: VerifiedHook, event: Received): Promise<void> {
  const log = deps.logger();
  const number = await heldNumber(deps, event.to, hook);
  if (number === null) {
    log.warn('sms.received_not_ours', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  // A sender with no E.164 number (a short code, a name) can't be answered or opted out.
  if (!E164Schema.safeParse(event.from).success) {
    log.info('sms.received_from_no_number', { adapter: carrier, event_id: hook.eventId, orgId: number.org_id });
    return;
  }
  const from = event.from;
  const segments = estimateSegments(event.body);
  const optOut = isOptOut(event.body);
  const optIn = !optOut && isOptIn(event.body);
  const applied = await withOrg(deps.db, number.org_id, async (tx) => {
    const kept = await scoped(tx, async (trx): Promise<string | null> => {
      const at = hook.receivedAt;
      const id = newPrefixedId(MESSAGE_ID_PREFIX);
      const repeat = await trx
        .selectFrom('sms.messages')
        .select('id')
        .where('carrier', '=', carrier)
        .where('carrier_message_id', '=', event.messageId)
        .executeTakeFirst();
      if (repeat !== undefined) return null;
      const thread = await touchThread(tx, trx, { orgId: number.org_id, phoneNumberId: number.id, other: from, at });
      await trx
        .insertInto('sms.messages')
        .values({
          id,
          org_id: number.org_id,
          thread_id: thread.id,
          direction: 'inbound',
          body: event.body,
          segments,
          status: 'received',
          carrier,
          carrier_message_id: event.messageId,
          credential_id: hook.credential.id,
          occurred_at: at,
          status_at: at,
        })
        .execute();
      await emitMessage(tx, trx, SMS_EVENTS.messageReceived, id);
      if (optOut) {
        await trx
          .insertInto('sms.opt_outs')
          .values({
            org_id: number.org_id,
            phone_number_id: number.id,
            other_e164: from,
            opted_out_at: at,
            keyword: keywordOf(event.body),
          })
          .onConflict((oc) =>
            oc
              .columns(['org_id', 'phone_number_id', 'other_e164'])
              .doUpdateSet({ opted_out_at: at, keyword: keywordOf(event.body) }),
          )
          .execute();
        await trx.updateTable('sms.threads').set({ opted_out_at: at }).where('id', '=', thread.id).execute();
        await emitThread(tx, trx, thread.id);
      } else if (optIn) {
        await trx
          .deleteFrom('sms.opt_outs')
          .where('org_id', '=', number.org_id)
          .where('phone_number_id', '=', number.id)
          .where('other_e164', '=', from)
          .execute();
        if (thread.opted_out_at !== null) {
          await trx.updateTable('sms.threads').set({ opted_out_at: null }).where('id', '=', thread.id).execute();
          await emitThread(tx, trx, thread.id);
        }
      }
      return id;
    });
    if (kept === null) return false;
    await deps.limits().countUse(tx, {
      ...textUse('text_received', kept, segments, paidBy(hook.credential)),
      vendor: carrier,
    });
    if (optOut) await withdrawConsent(deps, tx, carrier, hook, event, from);
    return true;
  });
  log.info(optOut ? 'sms.opt_out' : optIn ? 'sms.opt_in' : 'sms.received', {
    adapter: carrier,
    event_id: hook.eventId,
    orgId: number.org_id,
    repeat: !applied,
  });
}

/**
 * The consent service's record of the opt-out (11.3 "Opt-out"), in the same transaction as the text:
 * consent to texts withdrawn, for every purpose. While consent isn't wired the STOP list still holds,
 * and an error is logged (QUESTIONS.md Q13).
 */
async function withdrawConsent(
  deps: SmsDeps,
  tx: OrgTransaction,
  carrier: string,
  hook: VerifiedHook,
  event: Received,
  from: string,
): Promise<void> {
  const consent = deps.consent();
  if (consent === null) {
    deps.logger().error('sms.consent_not_wired', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  await consent.record(tx, {
    phone: from as never,
    channel: 'sms',
    purpose: 'any',
    status: 'withdrawn',
    source: { kind: 'message', ref: event.messageId },
    wording: event.body.trim(),
    at: hook.receivedAt,
  });
}

/** How far each status shows a text got; a status never moves a text back. */
const REACHED: Readonly<Record<string, number>> = {
  queued: 0,
  sending: 1,
  sent: 2,
  delivered: 3,
  undelivered: 3,
  failed: 3,
};

async function status(deps: SmsDeps, carrier: string, hook: VerifiedHook, event: Status): Promise<void> {
  const log = deps.logger();
  // The sender names its number in the status URL (CARRIER_STATUS_URL_PARAMS.number; contracts Q265),
  // which the carrier's signature covers.
  const sender = hook.query[CARRIER_STATUS_URL_PARAMS.number] ?? '';
  const number = await heldNumber(deps, sender, hook);
  if (number === null) {
    log.warn('sms.status_not_ours', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  await withOrg(deps.db, number.org_id, async (tx) => {
    const settled = await scoped(tx, async (trx) => {
      const row = await trx
        .selectFrom('sms.messages')
        .select(['id', 'status', 'segments', 'source_module'])
        .where('carrier', '=', carrier)
        .where('carrier_message_id', '=', event.messageId)
        .where('direction', '=', 'outbound')
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return null;
      const forward = (REACHED[event.status] ?? 0) > (REACHED[row.status] ?? 0);
      const segments = event.segments !== null && event.segments !== row.segments ? event.segments : null;
      if (!forward && segments === null) return null;
      await trx
        .updateTable('sms.messages')
        .set({
          ...(forward ? { status: event.status, status_at: hook.receivedAt } : {}),
          ...(forward && (event.status === 'failed' || event.status === 'undelivered')
            ? { error_code: `carrier_${event.status}` }
            : {}),
          ...(segments === null ? {} : { segments }),
        })
        .where('id', '=', row.id)
        .execute();
      await emitMessage(tx, trx, SMS_EVENTS.messageUpdated, row.id);
      const failed = (forward ? event.status : row.status) === 'failed';
      return { id: row.id, sourceModule: row.source_module, segments: failed ? 0 : (segments ?? row.segments) };
    });
    if (settled === null) return;
    await countSent(tx, deps, {
      messageId: settled.id,
      sourceModule: settled.sourceModule,
      segments: settled.segments,
      paidBy: paidBy(hook.credential),
      carrier,
    });
  });
}
