// An engine's webhook (10.1; 9.1 steps 2 to 5, 2b to 3b; 9.2 "Out-B bridge" step 3): one handler for
// every engine, written against VoiceEngine, with the adapter the route names. It checks the
// signature with the route token's credential, then:
// - an incoming call: finds the organization from the dialled number, refuses a number not served
//   (404) and a blocked caller (603), passes the call on (503) when the organization is out of minutes
//   or suspended, writes the call row, signs the call token and answers with the session plan, then
//   hands the call to the runners (inbound.ts);
// - an Out-B bridge (`X-DR-Task`): finds the task's call, and answers with the outbound plan
//   (bridge.ts);
// - call events (Ultravox, ElevenLabs): hands them to the runner that follows the call.
// A webhook touches only the rows of the organization its number or task names: the number or the
// task's call is read as the platform, and everything else in that organization's transaction.

import { type ApiEnv, ApiProblem, domain, type Services, services } from '@devresponse/voice-api-kit';
import {
  type IncomingCall,
  isVendorError,
  METRICS,
  type MetricAttributes,
  SIP_REJECT_STATUS,
  type VerifiedHook,
  type VoiceEngine,
  type VoiceEvent,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import { recordDuration } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import type { Context } from 'hono';
import { acceptBridge } from './bridge.ts';
import { errorFields } from './errors.ts';
import { acceptInbound } from './inbound.ts';
import { scoped } from './tables.ts';
import { EMPTY_OK, rawRequest, recordHealth, toResponse } from './webhook.ts';

/** What one engine webhook works with. */
export interface EngineHook {
  services: Services;
  /** The engine the route names, unbound: only for what needs no credential. */
  engine: VoiceEngine;
  hook: VerifiedHook;
  /** The URL the webhook was sent to, for the public origin when none is configured. */
  requestUrl: string;
  /** When the webhook arrived, on the monotonic clock (performance.now()), for CALL_SETUP_DURATION. */
  arrivedAt: number;
  /** Whether this webhook's call setup duration is recorded already: once per incoming call. */
  measured: boolean;
}

/** How call setup answered an incoming call (METRICS.CALL_SETUP_DURATION; QUESTIONS.md Q14). */
export type SetupOutcome = MetricAttributes<typeof METRICS.CALL_SETUP_DURATION>['outcome'];

/**
 * Records the incoming call's setup duration, from the webhook's arrival to now, once per webhook: the
 * engine's accept or reject has just returned (13.4 "Call-setup webhook accepted"; QUESTIONS.md Q14).
 */
export function recordSetupDuration(ctx: EngineHook, outcome: SetupOutcome): void {
  if (ctx.measured) return;
  ctx.measured = true;
  recordDuration(METRICS.CALL_SETUP_DURATION, performance.now() - ctx.arrivedAt, { outcome });
}

/** A repeated webhook for a call another copy already answers: no data point of its own (Q14). */
export function skipSetupDuration(ctx: EngineHook): void {
  ctx.measured = true;
}

/** Handles one engine webhook end to end. `adapterId` is the engine the route names. */
export async function handleEngineHook(c: Context<ApiEnv>, adapterId: string, routeToken: string): Promise<Response> {
  const arrivedAt = performance.now();
  const s = services(c);
  const engine = s.adapters.adapter('voice.inbound', adapterId);
  // A vendor with no adapter yet answers as an unknown route token does (briefs QUESTIONS.md Q18).
  if (engine === null) throw new ApiProblem('not_found');
  const credential = await domain(s, 'credentials').byRouteToken(engine.vendor, routeToken);
  if (credential === null) throw new ApiProblem('not_found');
  const request = await rawRequest(c, s);
  const hook = await engine.verifyWebhook(request, routeToken);
  if (hook === null) throw new ApiProblem('unauthorized', { detail: "The signature doesn't match." });
  const ctx: EngineHook = { services: s, engine, hook, requestUrl: c.req.url, arrivedAt, measured: false };

  const call = engine.parseIncoming(hook);
  if (call !== null) return toResponse(await incoming(ctx, call));
  const events = engine.parseEvents(hook);
  if (events !== null) {
    await deliverEvents(ctx, events.engineCallId, events.events);
    return toResponse(EMPTY_OK);
  }
  s.logger.info('call_setup.hook_ignored', { adapter: engine.id, event_id: hook.eventId });
  return toResponse(EMPTY_OK);
}

/** An incoming call or an Out-B bridge, answered once per engine call (10.1 "idempotent"). */
async function incoming(ctx: EngineHook, call: IncomingCall): Promise<WebhookResponse> {
  const { services: s } = ctx;
  // The same engine call again (a retried webhook) answers as the first did, an empty 200, and writes
  // nothing more: the first already accepted or rejected it through the vendor (QUESTIONS.md Q1).
  const known = await withPlatform(s.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('calls.calls')
        .select(['id'])
        .where('engine', '=', call.engine)
        .where('engine_call_id', '=', call.engineCallId)
        .executeTakeFirst(),
    ),
  );
  if (known !== undefined) {
    s.logger.info('call_setup.retry', { call_id: known.id, adapter: call.engine, event_id: ctx.hook.eventId });
    return EMPTY_OK;
  }
  try {
    return call.taskId === null ? await acceptInbound(ctx, call) : await acceptBridge(ctx, call, call.taskId);
  } catch (error) {
    // Whatever failed before the answer, the caller still reaches the agent or the safety net: pass
    // the call on (briefs QUESTIONS.md Q21).
    s.logger.error('call_setup.failed', { adapter: call.engine, event_id: ctx.hook.eventId, ...errorFields(error) });
    const dependency = call.taskId === null ? 'voice.inbound' : 'voice.outbound';
    return await rejectCall(ctx, call, SIP_REJECT_STATUS.PASS_ON, dependency, 'failed');
  } finally {
    // An answer that threw on its way out still ends this call's setup; a retry never gets here.
    recordSetupDuration(ctx, 'failed');
  }
}

/**
 * Rejects the call on the engine the webhook came from, bound to the webhook's credential (7.5 "Per
 * call"), and records the vendor's answer as a health sample. A reject the vendor refuses answers an
 * empty 200: the carrier moves on after its no-answer timeout (contracts Q7).
 */
export async function rejectCall(
  ctx: EngineHook,
  call: IncomingCall,
  status: 404 | 503 | 603,
  dependency: 'voice.inbound' | 'voice.outbound',
  /** `rejected` when call setup turns the call away on purpose, `failed` when it couldn't answer it. */
  outcome: Exclude<SetupOutcome, 'accepted'>,
): Promise<WebhookResponse> {
  const { services: s, hook } = ctx;
  const engine = boundEngine(ctx, dependency);
  const startedAt = performance.now();
  try {
    const { webhookResponse } = await engine.reject(call, status);
    recordSetupDuration(ctx, outcome);
    await recordHealth(s, { dependency, adapter: engine.id, credential: hook.credential, startedAt, failure: null });
    return webhookResponse;
  } catch (error) {
    if (!isVendorError(error)) throw error;
    recordSetupDuration(ctx, 'failed');
    await recordHealth(s, {
      dependency,
      adapter: engine.id,
      credential: hook.credential,
      startedAt,
      failure: error.kind,
    });
    s.logger.warn('call_setup.reject_failed', { adapter: engine.id, sip_status: status, code: error.kind });
    return EMPTY_OK;
  }
}

/** The route's engine bound to the webhook's credential, for the call's requests (7.5 "Per call"). */
export function boundEngine(ctx: EngineHook, dependency: 'voice.inbound' | 'voice.outbound'): VoiceEngine {
  return ctx.services.adapters.adapter(dependency, ctx.engine.id, { credential: ctx.hook.credential }) ?? ctx.engine;
}

/**
 * Call events an engine sent by webhook (Ultravox, ElevenLabs; contracts Q260), handed to the runner in
 * the call's organization. Events for no call of ours, or for a call whose credential isn't the
 * webhook's, answer 200 and are logged without their content.
 */
async function deliverEvents(ctx: EngineHook, engineCallId: string, events: readonly VoiceEvent[]): Promise<void> {
  const { services: s, hook } = ctx;
  const row = await withPlatform(s.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('calls.calls')
        .select(['id', 'org_id', 'credential_id'])
        .where('engine', '=', ctx.engine.id)
        .where('engine_call_id', '=', engineCallId)
        .executeTakeFirst(),
    ),
  );
  const ours =
    row !== undefined &&
    (hook.credential.source === 'default' || hook.credential.orgId === row.org_id) &&
    (row.credential_id === null || row.credential_id === hook.credential.id);
  if (!ours) {
    s.logger.info('call_setup.events_unknown_call', {
      adapter: ctx.engine.id,
      event_id: hook.eventId,
      count: events.length,
    });
    return;
  }
  await withOrg(s.db, row.org_id, (tx) => domain(s, 'handoff').deliverEvents(tx, row.id, events));
}
