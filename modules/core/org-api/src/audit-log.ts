// The audit log's writer (design 8 `audit_log`; 10.4 "Act as an organization"; 12 "Operator access":
// "Every /v1/ops call and act-as use is audited and visible to the organization in /v1/audit"; api-kit
// QUESTIONS.md Q6). The API kit hands it every write, every `/v1/ops` request and every `DR-Act-As`
// request once answered; it inserts one row in one statement. A failed insert throws, and the API kit
// then answers 500, so nothing is read or changed as an organization without a trace.
//
// `org_id` is the organization acted in. For an `/v1/ops` request it is the organization the route
// names (`/v1/ops/orgs/{id}…`, `/v1/ops/billing/accounts/{org}…`, the call's own organization on
// `/v1/ops/calls/{id}/hangup`, the code's own on `/v1/ops/qr/codes/{slug}`), else null, so the organization sees in `/v1/audit` every operator
// call that touched it. A hang-up's call is read as the calls module in a nested
// `inModulePlatform(tx, 'calls', …)` (`callOrg`; README.md "Other modules' tables"), then the row is
// inserted as core, in the same transaction. `module` is the module whose route answered (AUDIT_MODULES).

import type { AuditedRequest, RequestAudit } from '@devresponse/voice-api-kit';
import { ROUTE_SCOPES, type RouteGroup } from '@devresponse/voice-contracts';
import {
  type AnyTransaction,
  inModulePlatform,
  type ModuleName,
  type VoiceDatabase,
  withPlatform,
} from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { core } from './db.ts';

/** The module each route group belongs to (`core.audit_log.module`; db/README.md, "Modules"). */
export const AUDIT_MODULES: Readonly<Record<RouteGroup, ModuleName>> = {
  me: 'core',
  openapi: 'core',
  org: 'core',
  enrolments: 'billing',
  agents: 'core',
  facts: 'knowledge',
  uploads: 'core',
  knowledge: 'knowledge',
  deletions: 'core',
  events: 'webhooks',
  numbers: 'core',
  credentials: 'ops',
  contacts: 'core',
  consents: 'core',
  do_not_call: 'calls',
  calls: 'calls',
  call_tasks: 'calls',
  code_messages: 'calls',
  campaigns: 'calls',
  appointments: 'appointments',
  messages: 'calls',
  sms: 'sms',
  inbox: 'inbox',
  'chat.widgets': 'chat',
  'chat.channels': 'chat',
  'chat.conversations': 'chat',
  'chat.usage': 'chat',
  qr: 'qr',
  'email.mailboxes': 'email',
  'email.threads': 'email',
  dashboard: 'core',
  usage: 'billing',
  'billing.plans': 'billing',
  'billing.account': 'billing',
  'billing.entitlements': 'billing',
  'billing.checkout': 'billing',
  'billing.portal': 'billing',
  'billing.history': 'billing',
  webhooks: 'webhooks',
  audit: 'core',
  'ops.orgs': 'core',
  'ops.vendors': 'ops',
  'ops.search_index': 'knowledge',
  'ops.routes': 'ops',
  'ops.credentials': 'ops',
  'ops.usage': 'billing',
  'ops.chat': 'chat',
  'ops.qr': 'qr',
  'ops.jobs': 'ops',
  'ops.calls': 'calls',
  'ops.dncl': 'calls',
  'ops.audit': 'core',
  'ops.health': 'ops',
  'ops.events': 'webhooks',
  'ops.billing.catalog': 'billing',
  'ops.billing.accounts': 'billing',
  'ops.billing.promos': 'billing',
  'ops.billing.margins': 'billing',
  'ops.billing.checks': 'billing',
  'ops.billing.provider': 'billing',
};

/** The `/v1/ops` routes whose `{id}` names an organization. */
const OPS_ORG_ROUTE_PREFIX = '/v1/ops/orgs/{id}';
/** The `/v1/ops` routes whose `{org}` names an organization. */
const OPS_BILLING_ROUTE_PREFIX = '/v1/ops/billing/accounts/{org}';
/** The operator's hang-up, whose `{id}` is a call: the row goes to the call's own organization. */
const OPS_HANGUP_ROUTE = '/v1/ops/calls/{id}/hangup';
/** The operator's look at a printed code and the block on it: the row goes to the code's organization. */
const OPS_QR_ROUTE = '/v1/ops/qr/codes/{slug}';

export interface AuditRow {
  org_id: string | null;
  module: ModuleName;
  /** Set when the organization is the call's, looked up in the insert itself. */
  call_id: string | null;
  /** Set when the organization is the printed code's, looked up in the insert itself. */
  qr_slug: string | null;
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
  let qrSlug: string | null = null;
  if (ops) {
    orgId = null;
    if (request.route === OPS_HANGUP_ROUTE) callId = params.id ?? null;
    else if (request.route === OPS_QR_ROUTE) qrSlug = params.slug?.toLowerCase() ?? null;
    else if (request.route?.startsWith(OPS_ORG_ROUTE_PREFIX) === true) orgId = params.id ?? null;
    else if (request.route?.startsWith(OPS_BILLING_ROUTE_PREFIX) === true) orgId = params.org ?? null;
  }
  return {
    org_id: orgId,
    module: AUDIT_MODULES[request.group],
    call_id: callId,
    qr_slug: qrSlug,
    at: request.at,
    actor: request.caller.userId,
    actor_source: `${request.caller.source.kind}:${request.caller.source.id}`,
    act_as: request.actAs,
    method: request.method,
    // A replayed Idempotency-Key request has no route; its path holds IDs only (api-kit Q6).
    route,
    target_id: params.id ?? params.org ?? params.slug ?? null,
    status: request.status,
    request_id: null,
  };
}

/** The organization of a call, or null when there is none: a nested read of `calls.calls`, as the calls module. */
export async function callOrg(tx: AnyTransaction, callId: string): Promise<string | null> {
  const row = await inModulePlatform(tx, 'calls', (db) =>
    db.selectFrom('calls.calls').select('org_id').where('id', '=', callId).executeTakeFirst(),
  );
  return row?.org_id ?? null;
}

/** The organization of a printed QR code, or null when there is none: as `callOrg`, as the qr module. */
export async function qrCodeOrg(tx: AnyTransaction, slug: string): Promise<string | null> {
  const row = await inModulePlatform(tx, 'qr', (db) =>
    db.selectFrom('qr.codes').select('org_id').where('slug', '=', slug).executeTakeFirst(),
  );
  return row?.org_id ?? null;
}

/** W1-API's `RequestAudit`: the integrator passes it as `createApiApp({ audit })`. */
export function createAuditLog(options: { db: Kysely<VoiceDatabase> }): RequestAudit {
  return {
    async record(request) {
      const row = auditRow(request);
      // One transaction: the call's organization, when the route names a call, is read before the insert.
      await withPlatform(options.db, async (tx) => {
        let orgId = row.org_id;
        if (row.call_id !== null) orgId = await callOrg(tx, row.call_id);
        else if (row.qr_slug !== null) orgId = await qrCodeOrg(tx, row.qr_slug);
        await core(tx, (db) =>
          db
            .insertInto('core.audit_log')
            .values({
              org_id: orgId,
              module: row.module,
              at: row.at,
              actor: row.actor,
              actor_source: row.actor_source,
              act_as: row.act_as,
              method: row.method,
              route: row.route,
              target_id: row.target_id,
              status: row.status,
              request_id: row.request_id,
            })
            .execute(),
        );
      });
    },
  };
}
