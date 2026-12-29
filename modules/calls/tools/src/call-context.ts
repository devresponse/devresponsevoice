// The call a tool request works for (design 6.3, 10.3; contracts Q259). api-kit's `callTokenAuth`
// has checked the token's signature, key and expiry before a tool route's handler runs. What is left
// here, on every request and before the dispatcher runs:
// - the token is revoked when its call ends: the token's call, read as the token's organization, has
//   `ended_at` set, or can't be read at all (QUESTIONS.md Q2), and the request is a 401, as an
//   expired token is;
// - the token names the tools the call may use: any other is a 403;
// - the CallContext every service gets: the token's organization, agent, call, direction and task,
//   the other party's number from the call row, and, inbound, whether the call's own engine reports
//   key presses (7.1 "Per call": `adapter('voice.inbound', calls.engine)`, never `adapterFor`).
// Both refusals are problem+json, never a tool error (Q25).

import { type ApiEnv, ApiProblem, callToken, services } from '@devresponse/voice-api-kit';
import type { AdapterLookup, CallContext, CallTokenClaims, E164, ToolName } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Context } from 'hono';
import type { Kysely } from 'kysely';

/** As api-kit's callTokenAuth answers a token it refuses. */
const WWW_AUTHENTICATE = 'Bearer realm="devresponse-voice-tools", error="invalid_token"';

/** What a tool request needs of the call row. */
interface CallRow {
  agent_id: string;
  direction: string;
  task_id: string | null;
  from_number: string | null;
  to_number: string;
  engine: string;
  ended_at: Date | string | null;
}

/** Why a token's call can't be used: each is a 401 (6.3 "revoked when the call ends"). */
export type RevokedReason = 'call_not_found' | 'call_ended' | 'claims_do_not_match_call';

/** The CallContext for a token, or why its call can't be used. */
export type CallContextResult = { ok: true; ctx: CallContext } | { ok: false; reason: RevokedReason };

/**
 * Reads the token's call (calls.calls, as the calls module) as the token's organization, in a transaction of its own, and builds the
 * CallContext. Row-level security hides another organization's call, so a token can never reach one.
 */
export async function readCallContext(
  db: Kysely<VoiceDatabase>,
  adapters: AdapterLookup,
  claims: CallTokenClaims,
): Promise<CallContextResult> {
  const row: CallRow | undefined = await withOrg(db, claims.org, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.calls')
        .select(['agent_id', 'direction', 'task_id', 'from_number', 'to_number', 'engine', 'ended_at'])
        .where('id', '=', claims.call)
        .executeTakeFirst(),
    ),
  );
  if (row === undefined) return { ok: false, reason: 'call_not_found' };
  if (row.ended_at !== null) return { ok: false, reason: 'call_ended' };
  if (row.agent_id !== claims.agent || row.direction !== claims.direction) {
    return { ok: false, reason: 'claims_do_not_match_call' };
  }
  const base = { orgId: claims.org, agentId: claims.agent, callId: claims.call };
  if (claims.direction === 'inbound') {
    const engine = adapters.adapter('voice.inbound', row.engine);
    return {
      ok: true,
      ctx: {
        ...base,
        direction: 'inbound',
        taskId: null,
        phone: row.from_number as E164 | null,
        // An engine that isn't coded here can't be asked: no keypad, so `pin` is refused (Q21).
        keypad: engine?.can.keypadEvents === true,
      },
    };
  }
  if (row.task_id !== claims.task) return { ok: false, reason: 'claims_do_not_match_call' };
  return {
    ok: true,
    ctx: { ...base, direction: 'outbound', taskId: claims.task, phone: row.to_number as E164 },
  };
}

/** The 401 for a token whose call has ended (6.3), worded as an expired token's. */
export function revokedToken(): ApiProblem {
  return new ApiProblem('unauthorized', {
    detail: 'The call token is no longer valid: the call it was issued for has ended.',
    headers: { 'www-authenticate': WWW_AUTHENTICATE },
  });
}

/** The 403 for a tool the token doesn't name. */
export function toolNotAllowed(): ApiProblem {
  return new ApiProblem('not_allowed', { detail: "This call's token doesn't allow that tool." });
}

/** Whether the token names the tool (6.3 "allowed tools"). */
export function tokenAllows(claims: CallTokenClaims, name: string): name is ToolName {
  return (claims.tools as readonly string[]).includes(name);
}

/**
 * The CallContext of a tool request, after the token check: throws the 401 when the token's call has
 * ended, can't be read or doesn't match the token. Logs the reason, with the token's IDs.
 */
export async function requestCallContext(c: Context<ApiEnv>, logger: Logger): Promise<CallContext> {
  const claims = callToken(c);
  const { db, adapters } = services(c);
  const result = await readCallContext(db, adapters, claims);
  if (!result.ok) {
    logger.info('call token refused: its call has ended or does not match', {
      reason: result.reason,
      org_id: claims.org,
      call_id: claims.call,
      path: c.req.path,
    });
    throw revokedToken();
  }
  return result.ctx;
}
