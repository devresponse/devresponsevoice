// A carrier's webhook (10.1 `sms`, `call-status`, `amd`; briefs QUESTIONS.md Q18): one handler for
// every carrier, written against Carrier, with the adapter the route names. Call setup keeps nothing
// of its own: it passes each event to the service that owns it, in the organization the event's call
// or number names, and returns the adapter's reply.
// - `call.status`: an Out-B leg's progress to the dialer (DialerProgress.report; contracts Q174).
// - a code call's key and status (`code` in the URL): to the code messages (contracts Q280), whose answer
//   to a key says the code.
// - `amd`: the adapter's own reply, which bridges a human to the engine or plays the voicemail (9.2).
// - `sms.status`, `sms.received`: to the sms module (contracts SmsService.carrierEvent), which keeps
//   the text in its thread, counts a status's settled segments (14.4) and turns an opt-out word into a
//   withdrawal of consent to texts (11.3 "Opt-out"). The opt-out words live there (modules/sms/service
//   words.ts).

import { type ApiEnv, ApiProblem, domain, type Services, services } from '@devresponse/voice-api-kit';
import {
  CARRIER_STATUS_URL_PARAMS,
  type CarrierEvent,
  type CarrierId,
  type CodeCallEvent,
  type LegProgress,
  type VerifiedHook,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { Context } from 'hono';
import { scoped } from './tables.ts';
import { rawRequest, toResponse } from './webhook.ts';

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
  const answer = event === null ? null : await route(s, carrier.id, hook, event);
  return toResponse(answer ?? response);
}

/** Hands the event to its owner. Answers what the carrier does next, where the adapter's reply isn't it. */
async function route(
  s: Services,
  carrier: CarrierId,
  hook: VerifiedHook,
  event: CarrierEvent,
): Promise<WebhookResponse | null> {
  switch (event.type) {
    case 'code.key':
      return codeCall(s, carrier, hook, event);
    case 'call.status':
      if (hook.query[CARRIER_STATUS_URL_PARAMS.code] !== undefined) return codeCall(s, carrier, hook, event);
      await callStatus(s, carrier, hook, event);
      return null;
    case 'amd':
      // The adapter's reply does the work (9.2 steps 2 and 4); the leg's statuses tell the dialer.
      s.logger.info('call_setup.amd', { adapter: carrier, event_id: hook.eventId, result: event.result });
      return null;
    case 'sms.status':
    case 'sms.received':
      await textEvent(s, carrier, hook, event);
      return null;
  }
}

/** A code call's key or status (contracts Q280), to the service that placed it. */
async function codeCall(
  s: Services,
  carrier: CarrierId,
  hook: VerifiedHook,
  event: CodeCallEvent,
): Promise<WebhookResponse | null> {
  const codes = s.domains.codeMessages;
  if (codes === undefined) {
    s.logger.error('call_setup.code_messages_not_wired', { adapter: carrier, event_id: hook.eventId });
    return null;
  }
  return codes.carrierEvent({ carrier, hook, event });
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
  const callId = hook.query[CARRIER_STATUS_URL_PARAMS.call];
  if (progress === null) return;
  if (callId === undefined || callId === '') {
    s.logger.warn('call_setup.status_without_call', { adapter: carrier, event_id: hook.eventId });
    return;
  }
  const call = await withPlatform(s.db, (tx) =>
    scoped(tx, async (db) => {
      const row = await db
        .selectFrom('calls.calls')
        .select(['id', 'org_id'])
        .where('id', '=', callId)
        .where('direction', '=', 'outbound')
        .executeTakeFirst();
      if (row === undefined) return null;
      const leg = await db
        .selectFrom('calls.legs')
        .select('id')
        .where('org_id', '=', row.org_id)
        .where('call_id', '=', row.id)
        .where('credential_id', '=', hook.credential.id)
        .executeTakeFirst();
      return leg === undefined ? null : row;
    }),
  );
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
 * A text's status or a text received: the sms module's (W2-SMS; contracts SmsService.carrierEvent),
 * which stores it in its thread, counts a status's settled segments (14.4) and turns an opt-out word
 * into a withdrawal of consent to texts (11.3 "Opt-out"), each in the organization of the number the
 * event names. While the sms module isn't wired the event is dropped with an error line.
 */
async function textEvent(
  s: Services,
  carrier: string,
  hook: VerifiedHook,
  event: Extract<CarrierEvent, { type: 'sms.status' | 'sms.received' }>,
): Promise<void> {
  const sms = s.domains.sms;
  if (sms === undefined) {
    s.logger.error('call_setup.sms_not_wired', { adapter: carrier, event_id: hook.eventId, type: event.type });
    return;
  }
  await sms.carrierEvent({ carrier, hook, event });
}
