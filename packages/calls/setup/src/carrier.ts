// A carrier's webhook (10.1 `sms`, `call-status`, `amd`; briefs QUESTIONS.md Q18): one handler for
// every carrier, written against Carrier, with the adapter the route names. Call setup keeps nothing
// of its own: it passes each event to the service that owns it, in the organization the event's call
// or number names, and returns the adapter's reply.
// - `call.status`: an Out-B leg's progress to the dialer (DialerProgress.report; contracts Q174).
// - `amd`: the adapter's own reply, which bridges a human to the engine or plays the voicemail (9.2).
// - `sms.status`: the settled segments to the limits (BillingLimits.countTextSegments; 14.4).
// - `sms.received`: an opt-out word to consent (ConsentService.record; 11.3 "Opt-out"); any other text
//   is dropped, since phase 1 has no inbox.

import { type ApiEnv, ApiProblem, domain, type Services, services } from '@devresponse/voice-api-kit';
import { type CarrierEvent, E164Schema, type LegProgress, type VerifiedHook } from '@devresponse/voice-contracts';
import { platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Context } from 'hono';
import { paidByOf } from './inbound.ts';
import { rawRequest, toResponse } from './webhook.ts';

/** The query parameter the dialer puts the call's ID in, on a leg's status URL (contracts Q174). */
export const STATUS_CALL_PARAM = 'call';
/** The query parameter a sender puts the sending number in, on a text's status URL (QUESTIONS.md Q11). */
export const STATUS_NUMBER_PARAM = 'number';

/**
 * A reply that is only one of these words, in any case, with spaces around it ignored, withdraws the
 * person's consent to texts (briefs QUESTIONS.md Q18; 11.3 "Opt-out").
 */
export const OPT_OUT_WORDS: ReadonlySet<string> = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'ARRET',
  'ARRÊT',
]);

/** Whether a text is only an opt-out word (OPT_OUT_WORDS). */
export function isOptOut(body: string): boolean {
  return OPT_OUT_WORDS.has(body.normalize('NFC').trim().toUpperCase());
}

/** Handles one carrier webhook end to end. `adapterId` is the carrier the route names. */
export async function handleCarrierHook(c: Context<ApiEnv>, adapterId: string, routeToken: string): Promise<Response> {
  const s = services(c);
  const carrier = s.adapters.adapter('carrier', adapterId);
  // A carrier with no adapter yet answers as an unknown route token does (briefs QUESTIONS.md Q18).
  if (carrier === null) throw new ApiProblem('not_found');
  const credential = await domain(s, 'credentials').byRouteToken(carrier.vendor, routeToken);
  if (credential === null) throw new ApiProblem('not_found');
  const hook = await carrier.verifyWebhook(await rawRequest(c, s), routeToken);
  if (hook === null) throw new ApiProblem('unauthorized', { detail: "The signature doesn't match." });
  const { event, response } = await carrier.handleWebhook(hook);
  if (event !== null) await route(s, carrier.id, hook, event);
  return toResponse(response);
}

async function route(s: Services, carrier: string, hook: VerifiedHook, event: CarrierEvent): Promise<void> {
  switch (event.type) {
    case 'call.status':
      return callStatus(s, carrier, hook, event);
    case 'amd':
      // The adapter's reply does the work (9.2 steps 2 and 4); the leg's statuses tell the dialer.
      s.logger.info('call_setup.amd', { adapter: carrier, event_id: hook.eventId, result: event.result });
      return;
    case 'sms.status':
      return textStatus(s, carrier, hook, event);
    case 'sms.received':
      return textReceived(s, carrier, hook, event);
  }
}

/**
 * What a carrier status says about the leg (LegProgress; briefs QUESTIONS.md Q23): the SIP code as
 * received and `failure` null for now. `queued` says nothing yet, and `canceled` is the dialer's own
 * hang-up, so neither is reported (QUESTIONS.md Q12).
 */
export function legProgressOf(event: Extract<CarrierEvent, { type: 'call.status' }>): LegProgress | null {
  switch (event.status) {
    case 'queued':
    case 'canceled':
      return null;
    case 'ringing':
      return { kind: 'ringing' };
    case 'answered':
    case 'completed':
      return { kind: 'answered' };
    case 'busy':
    case 'no_answer':
      return { kind: 'failed', phase: 'ringing', sipCode: event.sipCode, failure: null };
    case 'failed':
      return { kind: 'failed', phase: 'pre_ring', sipCode: event.sipCode, failure: null };
  }
}

/**
 * An Out-B leg's status, reported to the dialer in the call's organization, only when the webhook's
 * credential is one the dialer placed a leg of that call with (contracts Q174: the `call` parameter
 * alone proves nothing). Anything else is dropped with a log line.
 */
async function callStatus(
  s: Services,
  carrier: string,
  hook: VerifiedHook,
  event: Extract<CarrierEvent, { type: 'call.status' }>,
): Promise<void> {
  const progress = legProgressOf(event);
  const callId = hook.query[STATUS_CALL_PARAM];
  if (progress === null) return;
  if (callId === undefined || callId === '') {
    s.logger.warn('call_setup.status_without_call', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const call = await withPlatform(s.db, async (tx) => {
    const db = platformDb(tx);
    const row = await db
      .selectFrom('calls')
      .select(['id', 'org_id'])
      .where('id', '=', callId)
      .where('direction', '=', 'outbound')
      .executeTakeFirst();
    if (row === undefined) return null;
    const leg = await db
      .selectFrom('call_attempt_legs')
      .select('id')
      .where('org_id', '=', row.org_id)
      .where('call_id', '=', row.id)
      .where('credential_id', '=', hook.credential.id)
      .executeTakeFirst();
    return leg === undefined ? null : row;
  });
  if (call === null) {
    s.logger.warn('call_setup.status_not_ours', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const dialer = s.domains.dialer;
  if (dialer === undefined) {
    // W2-DIAL's: until it is wired no outbound call is placed, so no status can be one of ours.
    s.logger.warn('call_setup.dialer_not_wired', { call_id: call.id, event_id: hook.eventId });
    return;
  }
  await withOrg(s.db, call.org_id, (tx) =>
    dialer.report(tx, {
      callId: call.id,
      leg: { carrierCallId: event.carrierCallId },
      progress,
      at: hook.receivedAt,
      eventId: hook.eventId,
    }),
  );
}

/**
 * The organization of a number, read as the platform, when the webhook's credential is the account
 * that holds it: texts go out and come in through the account that holds the number (7.1; review item
 * 65). Null otherwise.
 */
async function numberOrg(s: Services, e164: string, hook: VerifiedHook): Promise<string | null> {
  const number = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('phone_numbers')
      .select(['org_id', 'credential_id'])
      .where('e164', '=', e164)
      .executeTakeFirst(),
  );
  return number !== undefined && number.credential_id === hook.credential.id ? number.org_id : null;
}

/**
 * A text's settled segments, counted in the organization of the number that sent it (14.4). The sender
 * names that number in its status URL (STATUS_NUMBER_PARAM; QUESTIONS.md Q11), which the carrier's
 * signature covers.
 */
async function textStatus(
  s: Services,
  carrier: string,
  hook: VerifiedHook,
  event: Extract<CarrierEvent, { type: 'sms.status' }>,
): Promise<void> {
  if (event.segments === null) return;
  const sender = hook.query[STATUS_NUMBER_PARAM] ?? '';
  const orgId = E164Schema.safeParse(sender).success ? await numberOrg(s, sender, hook) : null;
  if (orgId === null) {
    s.logger.warn('call_setup.text_status_not_ours', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const segments = event.segments;
  await withOrg(s.db, orgId, (tx) =>
    domain(s, 'limits').countTextSegments(tx, {
      carrierMessageId: event.messageId,
      segments,
      paidBy: paidByOf(hook.credential),
    }),
  );
}

/**
 * A reply to a text: an opt-out word withdraws consent to texts, for every purpose (11.3 "Opt-out"), in
 * the organization of the number it was sent to. Anything else is dropped, logged without its body.
 */
async function textReceived(
  s: Services,
  carrier: string,
  hook: VerifiedHook,
  event: Extract<CarrierEvent, { type: 'sms.received' }>,
): Promise<void> {
  if (!isOptOut(event.body)) {
    s.logger.info('call_setup.text_dropped', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const orgId = await numberOrg(s, event.to, hook);
  const from = E164Schema.safeParse(event.from).success ? event.from : null;
  if (orgId === null || from === null) {
    s.logger.warn('call_setup.opt_out_not_ours', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const consent = s.domains.consent;
  if (consent === undefined) {
    // W2-CONS's: the opt-out can't be kept until consent is wired (QUESTIONS.md Q13).
    s.logger.error('call_setup.consent_not_wired', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  await withOrg(s.db, orgId, (tx) =>
    consent.record(tx, {
      phone: from,
      channel: 'sms',
      purpose: 'any',
      status: 'withdrawn',
      source: { kind: 'message', ref: event.messageId },
      wording: event.body.trim(),
      at: hook.receivedAt,
    }),
  );
  s.logger.info('call_setup.opt_out', { adapter: carrier, event_id: hook.eventId });
}
