// An inbound call (9.1 steps 3 to 5; IN-1, IN-7, IN-10; briefs QUESTIONS.md Q19 to Q21).
//
// 1. The dialled number names the organization: a platform read of `core.phone_numbers` by `e164`
//    (a number still held, with voice among its capabilities), the only read outside the organization. A number not served (none, no agent, a deleted agent or
//    organization), or a webhook through another organization's own credential: 404, and no row.
// 2. In the organization's transaction, in order: a blocked caller (603), then the limits (503 when
//    out of credits or suspended; the first minutes' credits are held for the call). Each refusal leaves an ended row and raises `call.ended` (Q20).
//    Otherwise the call row is written `ringing` and committed before the answer (Q21).
// 3. The plan: the fixed notice first, the greeting, the instructions with the date, time and hours,
//    the call token and the plan's call limit. Then `answer`. On `ok`, one transaction records the
//    answer, raises `call.started` and hands the call to the runners (contracts Q258). On `ok: false`,
//    or anything else failing before the answer, the row ends `failed` (`engine_failed`) and the call
//    is passed on (contracts Q7).

import { domain } from '@devresponse/voice-api-kit';
import {
  type AnswerResult,
  type CallId,
  type CountableCallUsage,
  checkSessionPlan,
  E164Schema,
  type InboundLimitReason,
  type IncomingCall,
  inboundGreetingText,
  inboundNotice,
  isVendorError,
  type OrgTransaction,
  type PaidBy,
  referenceOpeningAt,
  SIP_REJECT_STATUS,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { boundEngine, type EngineHook, recordSetupDuration, rejectCall, skipSetupDuration } from './engine.ts';
import { errorFields, isUniqueViolation } from './errors.ts';
import { greetingClipUrl } from './greeting.ts';
import { callTokenClaims, inboundInstructions, inboundTools, sessionPlan } from './plan.ts';
import { agentFields, contactIdForNumber, scoped } from './tables.ts';
import { EMPTY_OK, publicOrigin, recordHealth } from './webhook.ts';

const DEPENDENCY = 'voice.inbound';

/** Who pays for the call's engine: the organization's own key, or the platform's (7.5; BL-7). */
export function paidByOf(credential: { source: 'org' | 'default' }): PaidBy {
  return credential.source === 'org' ? 'org' : 'deployment';
}

type Decision =
  | { kind: 'not_served' }
  | { kind: 'refused'; status: 503 | 603 }
  | {
      kind: 'accepted';
      callId: string;
      orgId: string;
      agentId: string;
      startedAt: Date;
      callLimitSeconds: number;
      orgName: string;
      language: string;
      voice: string | undefined;
      greeting: string | null;
      greetingUploadId: string | null;
      instructions: string;
      hasTransferTargets: boolean;
    };

export async function acceptInbound(ctx: EngineHook, call: IncomingCall): Promise<WebhookResponse> {
  const { services: s, hook } = ctx;
  const credential = hook.credential;
  const notServed = () => rejectCall(ctx, call, SIP_REJECT_STATUS.NUMBER_NOT_SERVED, DEPENDENCY, 'rejected');
  if (call.to === null) return notServed();

  const to = call.to;
  const number = await withPlatform(s.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('core.phone_numbers')
        .select(['id', 'org_id', 'agent_id'])
        .where('e164', '=', to)
        .where('released_at', 'is', null)
        .where(sql<boolean>`'voice' = any(capabilities)`)
        .executeTakeFirst(),
    ),
  );
  if (number === undefined || number.agent_id === null) return notServed();
  // An organization's own credential starts calls only on its own numbers; the operator's default on
  // any organization's (7.5 "Resolution"; briefs W1-SETUP "Whose organization").
  if (credential.source === 'org' && credential.orgId !== number.org_id) {
    s.logger.warn('call_setup.foreign_credential', { adapter: call.engine, event_id: hook.eventId });
    return notServed();
  }
  const agentId = number.agent_id;

  let decision: Decision;
  try {
    decision = await withOrg(s.db, number.org_id, (tx) => decide(ctx, call, to, tx, number.id, agentId));
  } catch (error) {
    // Two copies of the same webhook at once: the other wrote the row and answers the call.
    if (isUniqueViolation(error)) {
      s.logger.info('call_setup.retry', { adapter: call.engine, event_id: hook.eventId });
      skipSetupDuration(ctx);
      return EMPTY_OK;
    }
    throw error;
  }
  if (decision.kind === 'not_served') return notServed();
  if (decision.kind === 'refused') return rejectCall(ctx, call, decision.status, DEPENDENCY, 'rejected');

  let plan: ReturnType<typeof sessionPlan>;
  try {
    if (decision.voice === undefined || decision.voice.trim() === '') {
      throw new TypeError(`agent ${decision.agentId} has no voice for ${call.engine} (QUESTIONS.md Q5)`);
    }
    const tools = inboundTools(decision.hasTransferTargets);
    const callToken = await domain(s, 'callTokens').sign(
      callTokenClaims({
        orgId: decision.orgId,
        agentId: decision.agentId,
        callId: decision.callId,
        startedAt: decision.startedAt,
        issuedAt: s.now(),
        callLimitSeconds: decision.callLimitSeconds,
        tools,
        task: null,
      }),
    );
    plan = sessionPlan({
      orgId: decision.orgId,
      agentId: decision.agentId,
      callId: decision.callId,
      direction: 'inbound',
      instructions: decision.instructions,
      greeting: {
        notice: inboundNotice(decision.orgName, decision.language),
        text: inboundGreetingText(decision.greeting, decision.language),
        fixtureUrl: await greetingClipUrl(s, ctx.engine, decision.orgId, decision.greetingUploadId),
      },
      voice: decision.voice,
      language: decision.language,
      edgeUrl: publicOrigin(s, ctx.requestUrl),
      callToken,
      tools,
      callLimitSeconds: decision.callLimitSeconds,
    });
    checkSessionPlan(plan);
  } catch (error) {
    s.logger.error('call_setup.plan_failed', { call_id: decision.callId, ...errorFields(error) });
    return failCall(ctx, call, decision.orgId, decision.callId, decision.agentId);
  }

  const engine = boundEngine(ctx, DEPENDENCY);
  const startedAt = performance.now();
  let result: AnswerResult;
  try {
    result = await engine.answer(call, plan);
  } catch (error) {
    if (!isVendorError(error)) {
      s.logger.error('call_setup.answer_threw', { call_id: decision.callId, ...errorFields(error) });
      return failCall(ctx, call, decision.orgId, decision.callId, decision.agentId);
    }
    result = { ok: false, failure: error.kind, detail: error.message };
  }
  await recordHealth(s, {
    dependency: DEPENDENCY,
    adapter: engine.id,
    credential,
    startedAt,
    failure: result.ok ? null : result.failure,
  });
  if (!result.ok) {
    s.logger.warn('call_setup.answer_failed', { call_id: decision.callId, code: result.failure });
    return failCall(ctx, call, decision.orgId, decision.callId, decision.agentId);
  }
  recordSetupDuration(ctx, 'accepted');

  const { callId, orgId } = decision;
  try {
    await withOrg(s.db, orgId, async (tx) => {
      await scoped(tx, async (db) => {
        await db
          .updateTable('calls.calls')
          .set({ status: 'in_progress', answered_at: s.now() })
          .where('id', '=', callId)
          .where('status', '=', 'ringing')
          .execute();
        await domain(s, 'events').emit(tx, {
          type: 'call.started',
          data: { call_id: callId, agent_id: decision.agentId, direction: 'inbound', task_id: null },
        });
      });
      await domain(s, 'handoff').handOff(tx, callId);
    });
  } catch (error) {
    // The engine has the call: the caller talks to the agent and the tools work. Without the hand-over
    // no runner follows it, so the operator hears of it here (runbook "A call no runner followed").
    s.logger.error('call_setup.handoff_failed', { call_id: callId, ...errorFields(error) });
  }
  s.logger.info('call_setup.answered', { call_id: callId, adapter: engine.id });
  return result.webhookResponse;
}

/**
 * The decision, in the organization's transaction: who the number and the agent are, the block and
 * the limits, and the call row. Refusals write their ended row here (Q20).
 */
async function decide(
  ctx: EngineHook,
  call: IncomingCall,
  to: string,
  tx: OrgTransaction,
  phoneNumberId: string,
  assignedId: string,
): Promise<Decision> {
  const { services: s, hook } = ctx;
  const agentId = await workingAgent(tx, await domain(s, 'limits').limitOf(tx, 'agents'), assignedId);
  const from = E164Schema.safeParse(call.from).success ? call.from : null;
  const read = await scoped(tx, async (db) => {
    const org = await db
      .selectFrom('core.orgs')
      .select(['name', 'timezone', 'locale', 'kit_status'])
      .where('id', '=', tx.orgId)
      .executeTakeFirst();
    const agent = await db
      .selectFrom('core.agents')
      .select(['id', 'voices', 'languages', 'greeting', 'greeting_upload_id', 'extra_instructions', 'transfer_targets'])
      .where('id', '=', agentId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    // The call names its contact from the caller ID (core's identities), which can be forged: it says
    // whose conversation this looks like, never that the caller proved who they are.
    const contactId = from === null ? null : await contactIdForNumber(db, from);
    return { org, agent: agent === undefined ? undefined : agentFields(agent), contactId };
  });
  const { org, agent } = read;
  if (org === undefined || org.kit_status === 'deleted' || agent === undefined) return { kind: 'not_served' };

  const now = s.now();
  const contact = from === null ? null : await domain(s, 'contacts').findByNumber(tx, from);
  const row = {
    org_id: tx.orgId,
    agent_id: agentId,
    contact_id: read.contactId,
    direction: 'inbound' as const,
    from_number: from,
    to_number: to,
    phone_number_id: phoneNumberId,
    engine: call.engine,
    engine_call_id: call.engineCallId,
    credential_id: hook.credential.id,
    credential_version: hook.credential.version,
    started_at: now,
  };
  const callId = newId('call');
  const limits = domain(s, 'limits');
  const paidBy = paidByOf(hook.credential);
  const refuse = async (status: 503 | 603, outcome: 'blocked' | InboundLimitReason): Promise<Decision> => {
    const id = callId;
    await scoped(tx, async (db) => {
      await db
        .insertInto('calls.calls')
        .values({ ...row, id, status: 'ended', outcome, ended_at: now, billed_seconds: 0 })
        .execute();
      await domain(s, 'events').emit(tx, {
        type: 'call.ended',
        data: { call_id: id, agent_id: agentId, direction: 'inbound', task_id: null, outcome, billed_seconds: 0 },
      });
    });
    // Recorded and free. It gives back what the call holds.
    await limits.countCall(tx, unansweredCall(id, call.engine, paidBy));
    s.logger.info('call_setup.refused', { call_id: id, outcome, sip_status: status });
    return { kind: 'refused', status };
  };

  if (contact?.blockedAt != null) return refuse(SIP_REJECT_STATUS.BLOCKED_CALLER, 'blocked');
  const check = await limits.checkInbound(tx, { paidBy });
  if (!check.allowed) return refuse(SIP_REJECT_STATUS.PASS_ON, check.reason);
  // The credits of the call's first minutes are held with the call's row, so calls that arrive together
  // can't all count on the same ones. The runner's clock goes on from here, and the finish settles it.
  const hold = await limits.clock(tx, { callId, direction: 'inbound', paidBy, connectedSeconds: 0 });
  if (hold.secondsLeft <= 0) return refuse(SIP_REJECT_STATUS.PASS_ON, 'out_of_minutes');
  const effect = await limits.effect(tx);

  const hours = referenceOpeningAt(await domain(s, 'knowledge').openingHours(tx), now);
  // W2-TASK's service, once it is wired: until then the line about open tasks is left out.
  const tasks = s.domains.tasks;
  const openTasks = from !== null && tasks !== undefined ? await tasks.listOpenForNumber(tx, from) : [];

  await scoped(tx, (db) =>
    db
      .insertInto('calls.calls')
      .values({ ...row, id: callId, status: 'ringing' })
      .execute(),
  );

  const language = agent.languages[0] ?? org.locale;
  return {
    kind: 'accepted',
    callId,
    orgId: tx.orgId,
    agentId,
    startedAt: now,
    callLimitSeconds: effect.callLimitSeconds,
    orgName: org.name,
    language,
    voice: agent.voices[call.engine],
    greeting: agent.greeting,
    greetingUploadId: agent.greeting_upload_id,
    instructions: inboundInstructions({
      orgName: org.name,
      timeZone: org.timezone,
      now,
      hours,
      extraInstructions: agent.extra_instructions,
      openTasks,
    }),
    hasTransferTargets: agent.transfer_targets.length > 0,
  };
}

/**
 * Who answers for the number's agent: itself, or the organization's first one when the tier has room for
 * fewer agents than there are (docs/design/billing-design.md, section 3, "After a downgrade"). The
 * oldest agents keep working.
 */
async function workingAgent(tx: OrgTransaction, limit: number | null, assignedId: string): Promise<string> {
  if (limit === null) return assignedId;
  const working = await scoped(tx, (db) =>
    db
      .selectFrom('core.agents')
      .select('id')
      .where('deleted_at', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .limit(limit)
      .execute(),
  );
  return working.some((agent) => agent.id === assignedId) ? assignedId : (working[0]?.id ?? assignedId);
}

/** A call that was never answered, as the billing module settles it: no credits, and none held any more. */
function unansweredCall(callId: CallId, vendor: string, paidBy: PaidBy): CountableCallUsage {
  return {
    callId,
    direction: 'inbound',
    vendor,
    paidBy,
    answered: false,
    rejected: true,
    billedSeconds: 0,
    transfersConnected: 0,
  };
}

/**
 * Ends a call row that couldn't be answered (`failed`, `engine_failed`), raises `call.ended`, gives the
 * credits held for it back, and passes the call on (contracts Q7; briefs QUESTIONS.md Q21). A call a fallback engine then answers is a new row.
 */
async function failCall(
  ctx: EngineHook,
  call: IncomingCall,
  orgId: string,
  callId: string,
  agentId: string,
): Promise<WebhookResponse> {
  const { services: s } = ctx;
  try {
    await withOrg(s.db, orgId, async (tx) => {
      const failed = await scoped(tx, async (db) => {
        const ended = await db
          .updateTable('calls.calls')
          .set({ status: 'failed', outcome: 'engine_failed', ended_at: s.now() })
          .where('id', '=', callId)
          .where('ended_at', 'is', null)
          .executeTakeFirst();
        if (ended.numUpdatedRows === 0n) return false;
        await domain(s, 'events').emit(tx, {
          type: 'call.ended',
          data: {
            call_id: callId,
            agent_id: agentId,
            direction: 'inbound',
            task_id: null,
            outcome: 'engine_failed',
            billed_seconds: 0,
          },
        });
        return true;
      });
      if (failed) {
        await domain(s, 'limits').countCall(tx, unansweredCall(callId, call.engine, paidByOf(ctx.hook.credential)));
      }
    });
  } catch (error) {
    s.logger.error('call_setup.end_failed', { call_id: callId, ...errorFields(error) });
  }
  return rejectCall(ctx, call, SIP_REJECT_STATUS.PASS_ON, DEPENDENCY, 'failed');
}
