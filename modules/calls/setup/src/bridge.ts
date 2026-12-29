// An Out-B bridge (9.2 "Out-B bridge" steps 2 and 3; contracts Q12): the carrier dialled the callee,
// its detection said "human", and it sent the call to the engine's SIP address with `X-DR-Task`.
// Call setup recognises the task and answers with the outbound plan.
//
// The bridge's call is the row the dialer wrote for the task, read as the platform before any
// organization transaction opens, as a dialled number is. It is accepted only when:
// - the row is outbound, not ended, not bridged yet (no engine call), on this engine, and on a route
//   where the carrier dials (`carrier-dials`);
// - the webhook's credential may act for that organization (an organization's own credential only for
//   its own tasks) and is the engine credential the dialer resolved for the call (`calls.credential_id`);
// - the task, read in the organization's transaction, is in progress.
// Anything else is a number not served (404). The row is the dialer's (W2-DIAL): call setup writes
// only the engine's call ID, which makes a retried webhook answer as the first did, and hands the call
// to the runners once the engine accepted it (contracts Q258: a call already waiting is left as it is).

import { domain } from '@devresponse/voice-api-kit';
import {
  type AnswerResult,
  checkSessionPlan,
  type IncomingCall,
  isVendorError,
  type OrgTransaction,
  outboundOpening,
  SIP_REJECT_STATUS,
  type WebhookResponse,
} from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { boundEngine, type EngineHook, recordSetupDuration, rejectCall, skipSetupDuration } from './engine.ts';
import { errorFields, isUniqueViolation } from './errors.ts';
import { callTokenClaims, outboundInstructions, outboundTools, sessionPlan } from './plan.ts';
import { agentFields, scoped } from './tables.ts';
import { EMPTY_OK, publicOrigin, recordHealth } from './webhook.ts';

const DEPENDENCY = 'voice.outbound';

export async function acceptBridge(ctx: EngineHook, call: IncomingCall, taskId: string): Promise<WebhookResponse> {
  const { services: s, hook } = ctx;
  const notServed = () => rejectCall(ctx, call, SIP_REJECT_STATUS.NUMBER_NOT_SERVED, DEPENDENCY, 'rejected');
  const credential = hook.credential;

  const row = await withPlatform(s.db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('calls.calls')
        .select(['id', 'org_id', 'agent_id', 'engine', 'engine_call_id', 'route', 'credential_id', 'started_at'])
        .where('task_id', '=', taskId)
        .where('direction', '=', 'outbound')
        .where('ended_at', 'is', null)
        .orderBy('started_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ),
  );
  const route = row?.route == null ? null : s.adapters.adapter('outbound.routes', row.route);
  const waits =
    row !== undefined &&
    row.engine === call.engine &&
    row.engine_call_id === null &&
    route?.method === 'carrier-dials' &&
    (credential.source === 'default' || credential.orgId === row.org_id) &&
    row.credential_id === credential.id;
  if (!waits) {
    s.logger.info('call_setup.bridge_not_waiting', { adapter: call.engine, event_id: hook.eventId });
    return notServed();
  }
  // The tasks are W2-TASK's: until their service is wired, no task can be confirmed, so no bridge is taken.
  const tasks = s.domains.tasks;
  if (tasks === undefined) {
    s.logger.warn('call_setup.bridge_without_tasks', { call_id: row.id });
    return notServed();
  }

  type Built = { plan: ReturnType<typeof sessionPlan> } | { notServed: true };
  let built: Built;
  try {
    built = await withOrg(s.db, row.org_id, async (tx: OrgTransaction): Promise<Built> => {
      const task = await tasks.get(tx, taskId);
      if (task === null || task.status !== 'in_progress') return { notServed: true };
      const read = await scoped(tx, async (db) => {
        const claimed = await db
          .updateTable('calls.calls')
          .set({ engine_call_id: call.engineCallId })
          .where('id', '=', row.id)
          .where('engine_call_id', 'is', null)
          .executeTakeFirst();
        if (claimed.numUpdatedRows === 0n) return null;
        const org = await db
          .selectFrom('core.orgs')
          .select(['name', 'timezone', 'locale'])
          .where('id', '=', tx.orgId)
          .executeTakeFirstOrThrow();
        const agent = await db
          .selectFrom('core.agents')
          .select(['voices', 'languages', 'extra_instructions', 'transfer_targets'])
          .where('id', '=', row.agent_id)
          .executeTakeFirstOrThrow();
        return { org, agent: agentFields(agent) };
      });
      if (read === null) return { notServed: true };
      const { org, agent } = read;
      const contact = await domain(s, 'contacts').get(tx, task.contactId);
      const effect = await domain(s, 'limits').effect(tx);
      const language = contact?.locale ?? agent.languages[0] ?? org.locale;
      const voice = agent.voices[call.engine];
      if (voice === undefined || voice.trim() === '') {
        throw new TypeError(`agent ${row.agent_id} has no voice for ${call.engine} (QUESTIONS.md Q5)`);
      }
      const tools = outboundTools(task, agent.transfer_targets.length > 0);
      const callToken = await domain(s, 'callTokens').sign(
        callTokenClaims({
          orgId: tx.orgId,
          agentId: row.agent_id,
          callId: row.id,
          startedAt: row.started_at,
          issuedAt: s.now(),
          callLimitSeconds: effect.callLimitSeconds,
          tools,
          task: taskId,
        }),
      );
      const plan = sessionPlan({
        orgId: tx.orgId,
        agentId: row.agent_id,
        callId: row.id,
        direction: 'outbound',
        instructions: outboundInstructions({
          orgName: org.name,
          timeZone: org.timezone,
          now: s.now(),
          task,
          extraInstructions: agent.extra_instructions,
        }),
        // The opening already says it is an AI and that the call is recorded (9.2 "Opening"; L-4).
        greeting: { notice: null, text: outboundOpening(org.name, contact?.name ?? null, language), fixtureUrl: null },
        voice,
        language,
        edgeUrl: publicOrigin(s, ctx.requestUrl),
        callToken,
        tools,
        callLimitSeconds: effect.callLimitSeconds,
      });
      checkSessionPlan(plan);
      return { plan };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      s.logger.info('call_setup.retry', { adapter: call.engine, event_id: hook.eventId });
      skipSetupDuration(ctx);
      return EMPTY_OK;
    }
    throw error;
  }
  if ('notServed' in built) return notServed();

  const engine = boundEngine(ctx, DEPENDENCY);
  const startedAt = performance.now();
  let result: AnswerResult;
  try {
    result = await engine.answer(call, built.plan);
  } catch (error) {
    if (!isVendorError(error)) throw error;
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
    // The dialer learns how the leg went from the carrier's statuses and owns the row (QUESTIONS.md Q7).
    s.logger.warn('call_setup.answer_failed', { call_id: row.id, code: result.failure });
    return rejectCall(ctx, call, SIP_REJECT_STATUS.PASS_ON, DEPENDENCY, 'failed');
  }
  recordSetupDuration(ctx, 'accepted');
  try {
    await withOrg(s.db, row.org_id, (tx) => domain(s, 'handoff').handOff(tx, row.id));
  } catch (error) {
    s.logger.error('call_setup.handoff_failed', { call_id: row.id, ...errorFields(error) });
  }
  s.logger.info('call_setup.bridged', { call_id: row.id, adapter: engine.id });
  return result.webhookResponse;
}
