// The audit log's writer (design 8 `audit_log`; 10.4 "Act as an organization"; 12 "Operator access":
// "Every /v1/ops call and act-as use is audited and visible to the organization in /v1/audit"; api-kit
// QUESTIONS.md Q6). The API kit hands it every write, every `/v1/ops` request and every `DR-Act-As`
// request once answered; it inserts one row in one statement. A failed insert throws, and the API kit
// then answers 500, so nothing is read or changed as an organization without a trace.
//
// `org_id` is the organization acted in. For an `/v1/ops` request it is the organization the route
// names (`/v1/ops/orgs/{id}…`, `/v1/ops/billing/accounts/{org}…`, the call's own organization on
// `/v1/ops/calls/{id}/hangup`), else null, so the organization sees in `/v1/audit` every operator
// call that touched it.

import type { AuditedRequest, RequestAudit } from '@devresponse/voice-api-kit';
import { ROUTE_SCOPES } from '@devresponse/voice-contracts';
import { type AuditLogTable, platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

/** The `/v1/ops` routes whose `{id}` names an organization. */
const OPS_ORG_ROUTE_PREFIX = '/v1/ops/orgs/{id}';
/** The `/v1/ops` routes whose `{org}` names an organization. */
const OPS_BILLING_ROUTE_PREFIX = '/v1/ops/billing/accounts/{org}';
/** The operator's hang-up, whose `{id}` is a call: the row goes to the call's own organization. */
const OPS_HANGUP_ROUTE = '/v1/ops/calls/{id}/hangup';

export interface AuditRow {
  org_id: string | null;
  /** Set when the organization is the call's, looked up in the insert itself. */
  call_id: string | null;
  at: Date;
  actor: string;
  actor_source: string;
  act_as: boolean;
  method: string;
  route: string;
  target_id: string | null;
  status: number;
  request_id: string | null;
}

/** What one audited request becomes, before the insert (exported for tests). */
export function auditRow(request: AuditedRequest): AuditRow {
  const ops = ROUTE_SCOPES[request.group].api === 'ops';
  const route = request.route ?? request.path;
  const params = request.params;
  let orgId: string | null = request.orgId;
  let callId: string | null = null;
  if (ops) {
    orgId = null;
    if (request.route === OPS_HANGUP_ROUTE) callId = params.id ?? null;
    else if (request.route?.startsWith(OPS_ORG_ROUTE_PREFIX) === true) orgId = params.id ?? null;
    else if (request.route?.startsWith(OPS_BILLING_ROUTE_PREFIX) === true) orgId = params.org ?? null;
  }
  return {
    org_id: orgId,
    call_id: callId,
    at: request.at,
    actor: request.caller.userId,
    actor_source: `${request.caller.source.kind}:${request.caller.source.id}`,
    act_as: request.actAs,
    method: request.method,
    // A replayed Idempotency-Key request has no route; its path holds IDs only (api-kit Q6).
    route,
    target_id: params.id ?? params.org ?? null,
    status: request.status,
    request_id: null,
  };
}

/** W1-API's `RequestAudit`: the integrator passes it as `createApiApp({ audit })`. */
export function createAuditLog(options: { db: Kysely<VoiceDatabase> }): RequestAudit {
  return {
    async record(request) {
      const row = auditRow(request);
      // One statement: the call's organization, when the route names a call, is read in the insert.
      const orgId =
        row.call_id === null
          ? sql<string | null>`${row.org_id}::text`
          : sql<string | null>`(select org_id from calls where id = ${row.call_id})`;
      await withPlatform(options.db, (tx) =>
        platformDb(tx)
          .insertInto('audit_log')
          .values({
            org_id: orgId,
            at: row.at,
            actor: row.actor,
            actor_source: row.actor_source,
            act_as: row.act_as,
            method: row.method as AuditLogTable['method'],
            route: row.route,
            target_id: row.target_id,
            status: row.status,
            request_id: row.request_id,
          })
          .execute(),
      );
    },
  };
}
